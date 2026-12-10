"""Fake Claude Code CLI for carried-over request tests (runtime::carried_request_tests).

Scenarios (argv[1]):
  match     re-asks the carried-over Bash call (keys in another order), then asks the identical call again
  mismatch  asks a different Bash call first
  ask       no tool call; replies and finishes (AskUserQuestion answers arrive in the prompt)
Every turn echoes the received prompt as assistant text ("ECHO: ...") so tests can read it.
"""
import sys, json

scenario = sys.argv[1]
APPROVED = {'description': 'Clean', 'command': 'rm -rf build'}  # same as the test's carried input, keys reordered


def out(v):
    print(json.dumps(v), flush=True)


def ask(rid, inp):
    out({'type': 'control_request', 'request_id': rid, 'request': {'subtype': 'can_use_tool', 'tool_name': 'Bash', 'input': inp}})


def finish(text):
    out({'type': 'assistant', 'message': {'id': 'm-' + text, 'content': [{'type': 'text', 'text': text}]}})
    out({'type': 'result', 'is_error': False})


for line in sys.stdin:
    v = json.loads(line)
    if v.get('type') == 'control_request':
        rid = 'freddai-title' if v['request']['subtype'] == 'generate_session_title' else v.get('request_id', 'init')
        out({'type': 'control_response', 'response': {'request_id': rid, 'subtype': 'success', 'response': {'title': 'T'}}})
    elif v.get('type') == 'user':
        content = v['message']['content']
        text = content if isinstance(content, str) else json.dumps(content)
        out({'type': 'system', 'subtype': 'init', 'session_id': 'provider-session'})
        out({'type': 'assistant', 'message': {'id': 'echo', 'content': [{'type': 'text', 'text': 'ECHO: ' + text}]}})
        if scenario == 'match':
            ask('p1', APPROVED)
        elif scenario == 'mismatch':
            ask('p1', {'command': 'rm -rf dist', 'description': 'Clean'})
        else:
            finish('answered')
    elif v.get('type') == 'control_response':
        rid = v['response']['request_id']
        behavior = v['response']['response']['behavior']
        if scenario == 'match' and rid == 'p1':
            ask('p2', dict(APPROVED))
        else:
            finish(rid + '-' + behavior)
