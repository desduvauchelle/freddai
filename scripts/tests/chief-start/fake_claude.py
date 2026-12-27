#!/usr/bin/env python3
"""Scripted Claude Code stand-in: no model and no account. In Master Chief's chat it makes the tool calls named by the
user's message through the real Freddai MCP bridge from --mcp-config; in any other thread it answers "Done."."""
import json, subprocess, sys

if sys.argv[1:3] == ['auth', 'status']:
    print('{"loggedIn": true}'); sys.exit(0)
if '--version' in sys.argv:
    print('2.1.0 (Claude Code)'); sys.exit(0)
if '/usage' in sys.argv:
    print(json.dumps({'type': 'assistant', 'usage_report': {'rate_limits': {'limits': [{'kind': 'session', 'percent': 5, 'resets_at': None}, {'kind': 'weekly_all', 'percent': 5, 'resets_at': None}]}}})); sys.exit(0)

BUBBLES = 'Change chat bubble styling in the Freddai app (desktop and mobile). User message bubbles get a color that can be changed in Settings; AI responses get no bubble, except the voice wrapper during calls.'
BASE = {'category': 'coding', 'difficulty': 'normal', 'user_requested': True}
CALLS = {  # what the user's message contains -> the chief's freddai_start_task arguments
    'color that we can change': {'title': 'Chat bubble colors in Settings', 'prompt': BUBBLES, 'request_id': 'bubbles-1226'},  # the call of 17:31: no project
    'larger text': {'title': 'Larger chat text', 'prompt': 'Make the chat text size adjustable in Freddai.', 'request_id': 'bubbles-1226'},  # the id is already used
    'agent that is gone': {'title': 'Rebuild the docs site', 'prompt': 'Rebuild the docs site in Freddai.', 'request_id': 'docs-1226', 'account': 'removed-agent'},  # cannot start
}


def out(v):
    print(json.dumps(v), flush=True)


class Mcp:
    def __init__(self):
        raw = sys.argv[sys.argv.index('--mcp-config') + 1]
        config = json.loads(raw if raw.lstrip().startswith('{') else open(raw).read())['mcpServers']['freddai']
        self.p = subprocess.Popen([config['command'], *config.get('args', [])], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.n = 0
        self.rpc('initialize', {'protocolVersion': '2025-11-25', 'capabilities': {}, 'clientInfo': {'name': 'fake', 'version': '1'}})
        self.p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); self.p.stdin.flush()

    def rpc(self, method, params):
        self.n += 1
        self.p.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': self.n, 'method': method, 'params': params}) + '\n'); self.p.stdin.flush()
        return json.loads(self.p.stdout.readline())


n = 0
def assistant(*content):
    global n
    n += 1
    out({'type': 'assistant', 'message': {'id': f'm-{n}-{id(content)}', 'role': 'assistant', 'content': list(content)}, 'session_id': 'fake'})


def chief(args):
    mcp = Mcp()
    spec = next(t for t in mcp.rpc('tools/list', {})['result']['tools'] if t['name'] == 'freddai_start_task')
    call = f"toolu_{args['request_id']}_{args['title'].replace(' ', '_')}"
    args = {**args, **BASE}
    assistant({'type': 'tool_use', 'id': call, 'name': 'mcp__freddai__freddai_start_task', 'input': args})
    result = mcp.rpc('tools/call', {'name': 'freddai_start_task', 'arguments': args})['result']
    out({'type': 'user', 'message': {'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': call, 'is_error': result['isError'], 'content': result['content'][0]['text']}]}, 'session_id': 'fake'})
    value = result.get('structuredContent') or {}
    print(json.dumps({'project_required': 'project' in spec['inputSchema']['required']}), file=sys.stderr)
    say = f"Started: [{value.get('title')}]({value['link']})." if value.get('thread') else f"{args['title']} did not start: that agent is no longer set up."
    assistant({'type': 'text', 'text': say})


for line in sys.stdin:
    v = json.loads(line)
    kind = v.get('request', {}).get('subtype')
    if kind:
        reply = {'title': 'Fixture'} if kind == 'generate_session_title' else {}
        out({'type': 'control_response', 'response': {'request_id': v['request_id'], 'subtype': 'success', 'response': reply}})
    elif v.get('type') == 'user':
        out({'type': 'system', 'subtype': 'init', 'session_id': 'fake'})
        out({'type': 'user', 'message': v['message'], 'uuid': v.get('uuid') or 'fake-uuid', 'isReplay': True, 'session_id': 'fake'})
        text = json.dumps(v['message'], ensure_ascii=False)
        args = next((a for key, a in CALLS.items() if key in text), None)
        if args and args['prompt'] not in text:
            chief(args)
        elif 'not a user message' not in text:  # a host notice needs no words
            assistant({'type': 'text', 'text': 'Done.'})
        out({'type': 'result', 'subtype': 'success', 'is_error': False, 'result': 'done', 'session_id': 'fake'})
