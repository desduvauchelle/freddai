#!/usr/bin/env python3
"""End to end: the owner writes to Master Chief, and its freddai_start_task calls go through the real MCP bridge and host.

A separate host on a temp root, sandboxed: no network, no Keychain, and the installed Claude CLI cannot be found, so the
scripted fake_claude.py is the only agent. Usage: run.py [freddai-native binary]. Writes output/chief-start/transcript.json,
which the desktop browser check renders."""
import json, os, pathlib, shutil, socket, subprocess, sys, tempfile, time

repo = pathlib.Path(__file__).resolve().parents[3]
binary = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else repo / 'target/debug/freddai-native').resolve()
tmp = pathlib.Path(tempfile.mkdtemp(prefix='fcs-', dir='/tmp')).resolve()
root, home, code = tmp / 'root', tmp / 'home', tmp / 'freddai'
for d in (root, home / '.local/bin', home / '.claude', code, tmp / 'docs-site'):
    d.mkdir(parents=True)
shutil.copy(pathlib.Path(__file__).with_name('fake_claude.py'), home / '.local/bin/claude')
real = shutil.which('claude')
hidden = {p for p in ('/opt/homebrew/bin/claude', '/usr/local/bin/claude', real, real and os.path.realpath(real)) if p}
profile = '(version 1)(allow default)(deny network-outbound (remote ip))(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))' + ''.join(f'(deny file-read* (literal "{p}"))' for p in hidden)
env = {'HOME': str(home), 'FREDDAI_ROOT': str(root), 'FREDDAI_COMMANDER_DIR': str(tmp / 'commander'), 'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'TMPDIR': str(tmp), 'USER': 'fixture'}
log = open(tmp / 'host.log', 'w')
host = subprocess.Popen(['sandbox-exec', '-p', profile, str(binary), '--host', str(root)], env=env, stdout=log, stderr=log)


def rpc(method, **params):
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(30); s.connect(str(root / 'host.sock'))
        s.sendall((json.dumps({'version': '2', 'method': method, 'params': params}) + '\n').encode())
        data = b''
        while not data.endswith(b'\n'):
            part = s.recv(1 << 16)
            if not part: break
            data += part
    reply = json.loads(data)
    if reply.get('error'): raise RuntimeError(f'{method}: {reply["error"]}')
    return reply.get('result', reply)


def until(what, check, seconds=30):
    end = time.time() + seconds
    while time.time() < end:
        try:
            if value := check(): return value
        except (OSError, RuntimeError, ValueError) as e: what = f'{what} ({e})'[:300]
        time.sleep(.2)
    raise SystemExit(f'timed out: {what}\n' + (tmp / 'host.log').read_text()[-3000:])


try:
    until('host', lambda: rpc('hello'))
    agents = {a['provider']: a['path'] for a in rpc('detect_agents')}
    assert agents['claude'] == str(home / '.local/bin/claude'), f'refusing to run with a real agent: {agents["claude"]}'
    rpc('connect_existing', provider='claude')
    project = rpc('import_project', path=str(code), color='#2563eb')
    rpc('import_project', path=str(tmp / 'docs-site'), color='#16a34a')
    db = lambda: rpc('snapshot')
    chief = until('Master Chief project', lambda: next((p for p in db()['projects'] if p.get('kind') == 'commander'), None))
    thread = None
    def say(text):
        global thread
        # A notice about a finished task may hold the chat for a moment.
        thread = until('the chat to be free', lambda: rpc('launch', project=chief['id'], existing=thread, prompt=text, options={'request_id': f'owner-{time.time_ns()}'}))
        return until('the reply to: ' + text, lambda: next((s for s in db()['sessions'] if s['id'] == thread and s['status'] in ('done', 'failed')), None))
    def result(session):
        body = [json.loads(m['text']) for m in session['messages'] if m['role'] == 'tool' and 'tool_result' in m['text']][-1]
        content = body['content']
        return json.loads(content if isinstance(content, str) else content[0]['text']), body.get('is_error')

    one, _ = result(say('Can we make the user chat bubbles in a color that we can change in the settings?'))
    print('1. start without a project:', json.dumps(one))
    assert one['thread'] and one['project'] == project['id'] and 'retry' not in one, one
    two, _ = result(say('Also give me larger text in chats.'))
    print('2. first try refused, retried:', json.dumps(two))
    assert two['thread'] not in (None, one['thread']) and two['project'] == project['id'] and 'already used' in two['retry']['reason'], two
    last = say('And rebuild the docs with the agent that is gone.')
    three, is_error = result(last)
    print('3. forced failure:', json.dumps(three))
    assert three['ok'] is False and is_error and 'tried twice' in three['error'], three
    sessions = db()['sessions']
    started = [s for s in sessions if s['project'] == project['id']]
    assert len(started) == 2 and not [s for s in sessions if s['project'] == chief['id'] and s['id'] != thread], [s['title'] for s in sessions]
    last = until('the chat to settle', lambda: next((s for s in db()['sessions'] if s['id'] == thread and s['status'] == 'done'), None))
    out = repo / 'output/chief-start'; out.mkdir(parents=True, exist_ok=True)
    keep = lambda s: {k: s.get(k) for k in ('id', 'title', 'project', 'status')}
    (out / 'transcript.json').write_text(json.dumps({'messages': last['messages'], 'threads': [keep(s) for s in started], 'projects': [{'id': project['id'], 'name': project['name'], 'color': '#2563eb'}]}, indent=1))
    print('PASS', out / 'transcript.json')
finally:
    host.terminate()
    try: host.wait(10)
    except subprocess.TimeoutExpired: host.kill()
    log.close()
    if sys.exc_info()[0] is None: shutil.rmtree(tmp, ignore_errors=True)
    else: print('kept', tmp, file=sys.stderr)
