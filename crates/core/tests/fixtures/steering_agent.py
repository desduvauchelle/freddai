"""Offline ACP protocol contract for interrupt-then-prompt steering; never starts a provider or authenticates.

Claude Code does not use this path any more (it queues steering into the running turn; see queue_steer_agent.py).
"""
import json, sys
provider = sys.argv[1]
scenario = sys.argv[2]
turn = 0
cancelled = False
permission_cancelled = False

def out(v):
    print(json.dumps(v), flush=True)

def permission():
    out({'id': 90 + turn, 'method': 'session/request_permission', 'params': {'sessionId': 'provider-session', 'options': [{'kind': 'allow_once', 'optionId': 'allow'}]}})

def text(value):
    out({'method': 'session/update', 'params': {'sessionId': 'provider-session', 'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': value}}}})

for line in sys.stdin:
    v = json.loads(line)
    method = v.get('method')
    if method == 'initialize':
        out({'id': 101, 'result': {'protocolVersion': 1, 'agentCapabilities': {'loadSession': True}, 'authMethods': [{'id': 'oauth-personal' if provider == 'gemini' else 'cached_token'}]}})
    elif method == 'authenticate':
        out({'id': 102, 'result': {}})
    elif method in ['session/new', 'session/load']:
        out({'id': 103, 'result': {'sessionId': 'provider-session', 'configOptions': [{'id': 'model', 'category': 'model', 'type': 'select', 'options': [{'value': 'fixture-model', 'name': 'Fixture'}]}]}})
    elif method == 'session/set_config_option':
        out({'id': 105, 'result': {}})
    elif method == 'session/cancel':
        assert turn == 1 and not cancelled
        cancelled = True
        if scenario == 'timeout':
            continue
        assert v['params']['sessionId'] == 'provider-session'
        out({'id': prompt_id, 'result': {'stopReason': 'cancelled'}})
    elif method == 'session/prompt':
        turn += 1
        assert turn <= 2
        content = v['params']['prompt']
        assert 'ATTACHMENT_FIXTURE_CONTENT' in json.dumps(content)
        if turn == 2:
            assert cancelled and permission_cancelled
            assert 'Revised direction' in json.dumps(content)
            assert v['params']['sessionId'] == 'provider-session'
        prompt_id = v['id']
        text('Before interruption' if turn == 1 else 'After interruption')
        permission()
    elif v.get('id') in [91, 92]:
        if turn == 1:
            assert v['result']['outcome'] == {'outcome': 'cancelled'}
            permission_cancelled = True
        else:
            assert v['result']['outcome']['optionId'] == 'allow'
            out({'id': prompt_id, 'result': {'stopReason': 'end_turn'}})
