"""Offline Claude Code stream-json agent: every user message gets one short assistant reply ("Reply N") and a result."""
import json, sys

n = 0


def out(v):
    print(json.dumps(v), flush=True)


for line in sys.stdin:
    v = json.loads(line)
    subtype = v.get('request', {}).get('subtype')
    if subtype == 'initialize':
        out({'type': 'control_response', 'response': {'request_id': 'init', 'subtype': 'success'}})
    elif subtype == 'generate_session_title':
        out({'type': 'control_response', 'response': {'request_id': v['request_id'], 'subtype': 'success', 'response': {'title': 'Fixture'}}})
    elif v.get('type') == 'user':
        n += 1
        out({'type': 'system', 'subtype': 'init', 'session_id': 'provider-session'})
        out({'type': 'assistant', 'message': {'id': f'message-{n}', 'content': [{'type': 'text', 'text': f'Reply {n}'}]}})
        out({'type': 'result', 'subtype': 'success', 'is_error': False, 'result': 'done', 'session_id': 'provider-session'})
