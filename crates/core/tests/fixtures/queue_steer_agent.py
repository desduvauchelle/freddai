"""Offline Claude Code stream-json contract for steering without interrupts and per-task stop.

Emulates `--replay-user-messages`: every stdin user message is echoed back as `isReplay` with its uuid, at the
moment the "CLI" consumes it. An `interrupt` control request is a test failure (the process exits with status 3).
"""
import json, sys, time

scenario = sys.argv[1]
steers = 0
n = 0
pending_steer = None
stop_n = 0


def out(v):
    print(json.dumps(v), flush=True)


def init():
    out({'type': 'system', 'subtype': 'init', 'session_id': 'provider-session'})


def text(value):
    global n
    n += 1
    out({'type': 'assistant', 'message': {'id': f'message-{n}', 'content': [{'type': 'text', 'text': value}]}})


def result():
    out({'type': 'result', 'subtype': 'success', 'is_error': False, 'result': 'done', 'session_id': 'provider-session'})


def replay(frame):
    out({'type': 'user', 'message': frame['message'], 'uuid': frame.get('uuid') or 'cli-generated-uuid', 'isReplay': True, 'session_id': 'provider-session'})


def sub_started():
    out({'type': 'system', 'subtype': 'task_started', 'task_id': 'sub', 'task_type': 'local_agent', 'description': 'Research agent'})


def sub_done():
    out({'type': 'system', 'subtype': 'task_notification', 'task_id': 'sub', 'status': 'completed', 'summary': 'Research agent'})


for line in sys.stdin:
    v = json.loads(line)
    subtype = v.get('request', {}).get('subtype')
    if subtype == 'initialize':
        out({'type': 'control_response', 'response': {'request_id': 'init', 'subtype': 'success'}})
    elif subtype == 'generate_session_title':
        out({'type': 'control_response', 'response': {'request_id': v['request_id'], 'subtype': 'success', 'response': {'title': 'Fixture'}}})
    elif subtype == 'interrupt':
        out({'type': 'fixture_error', 'error': 'interrupt must not be sent when steering Claude'})
        sys.exit(3)
    elif subtype == 'stop_task':
        assert v['request']['task_id'] == 'sub'
        if scenario == 'stop-error':
            out({'type': 'control_response', 'response': {'subtype': 'error', 'request_id': v['request_id'], 'error': 'Task is not stoppable'}})
            continue
        out({'type': 'control_response', 'response': {'subtype': 'success', 'request_id': v['request_id'], 'response': {}}})
        out({'type': 'system', 'subtype': 'task_updated', 'task_id': 'sub', 'patch': {'status': 'killed', 'end_time': 1}})
        out({'type': 'system', 'subtype': 'task_notification', 'task_id': 'sub', 'status': 'stopped', 'summary': 'Research agent'})
        # The stop notification wakes the model for a short turn of its own.
        init()
        text('Sub-agent was stopped')
        result()
    elif v.get('type') == 'user' and not v.get('uuid'):
        # The user's first prompt.
        init()
        replay(v)
        text('Working')
        if scenario in ('hold', 'stop', 'stop-error'):
            sub_started()
        if scenario in ('mid-turn', 'hold'):
            out({'type': 'control_request', 'request_id': 'permission-1', 'request': {'subtype': 'can_use_tool', 'tool_name': 'Bash', 'input': {'command': 'fixture'}}})
        if scenario in ('stop', 'stop-error'):
            result()
    elif v.get('type') == 'user':
        steers += 1
        prompt = json.dumps(v['message']['content'])
        if scenario == 'race':
            # The running turn ends first; only then does the CLI start a turn for the queued message.
            result()
            time.sleep(0.4)
            init()
            replay(v)
            text('Second turn')
            result()
        elif scenario == 'lost':
            result()
        elif scenario == 'card-after-steer':
            # A (sub-agent) permission request arrives before the CLI consumes the steer; the card must be shown, not auto-answered.
            pending_steer = v
            out({'type': 'control_request', 'request_id': 'permission-2', 'request': {'subtype': 'can_use_tool', 'tool_name': 'Bash', 'input': {'command': 'fixture'}}})
        elif steers == 1:
            pending_steer = v  # consumed at the next tool boundary: after the open permission request is answered
        else:
            init()
            replay(v)
            text(f'Hold turn {steers}')
            result()
            if 'Finish' in prompt:
                sub_done()
                init()
                text('Sub-agent finished')
                result()
    elif v.get('type') == 'control_response':
        resp = v['response']['response']
        if scenario == 'card-after-steer':
            assert resp['behavior'] == 'allow', resp
        else:
            assert resp['behavior'] == 'deny' and 'new instructions' in resp['message'], resp
        assert pending_steer is not None
        out({'type': 'user', 'message': {'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': 'tool-1', 'content': 'denied'}]}})
        replay(pending_steer)
        text('Steered')
        result()
