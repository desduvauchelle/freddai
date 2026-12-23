"""Shared plumbing for the computer-use live harnesses (computer-use-live-*.py). Not a test by itself.
Needs: /tmp/freddai-fixture (computer-use-fixture.swift), /tmp/freddai-focus-state (computer-use-focus-state.swift),
/tmp/freddai-activate (computer-use-activate.swift). Drives only the disposable fixture windows, through the helper's stdio JSON-RPC."""
import atexit, base64, json, os, signal, subprocess, sys, threading, time
TITLE = 'Freddai Computer Test Fixture'
SECRET = 's3cr3t-Value-42'  # the fixture's secure field value; must never appear in any helper output
OUT = '/tmp/cu-live'
os.makedirs(OUT, exist_ok=True)
_fixtures = []
_helpers = []

def kill_all():
    for f in _fixtures:
        try: f.kill()
        except Exception: pass
    for h in _helpers:
        try: h.p.kill()
        except Exception: pass
atexit.register(kill_all)

class Results:
    def __init__(self): self.rows = []
    def check(self, name, ok, detail=''):
        ok = bool(ok); self.rows.append((name, ok))
        print(('PASS ' if ok else 'FAIL ') + name + ('' if ok or detail == '' else ' -- ' + str(detail)[:600]), flush=True)
        return ok
    def info(self, *a): print('INFO', *a, flush=True)
    def summary(self):
        n = sum(ok for _, ok in self.rows); print(f'{n}/{len(self.rows)} passed', flush=True)
        return 0 if n == len(self.rows) else 1

class Helper:
    def __init__(self, binary):
        self.p = subprocess.Popen([binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        self.seq = 0; self.last_bytes = 0; self.last_ms = 0; self.secret_hits = 0
        _helpers.append(self)
    def call(self, name, **args):
        self.seq += 1
        t = time.time()
        self.p.stdin.write(json.dumps(dict(jsonrpc='2.0', id=self.seq, method='tools/call', params=dict(name=name, arguments=args))) + '\n'); self.p.stdin.flush()
        line = self.p.stdout.readline()
        self.last_ms = (time.time() - t) * 1000; self.last_bytes = len(line.encode())
        if not line: raise RuntimeError('helper closed stdout')
        if SECRET in line: self.secret_hits += 1
        r = json.loads(line)['result']
        if r.get('isError') and 'mac_locked' in json.dumps(r): raise SystemExit('STOP: helper returned mac_locked: ' + json.dumps(r)[:300])
        return r
    def alive(self): return self.p.poll() is None
    def close(self):
        try: self.p.stdin.close(); self.p.wait(timeout=5)
        except Exception: self.p.kill()

def meta(r):
    return json.loads(r['content'][0]['text'])
def ok_meta(r):
    assert not r.get('isError'), json.dumps(strip(r))[:1500]
    return meta(r)
def strip(r):
    """Result with image data removed (for printing)."""
    return {**r, 'content': [c if c.get('type') == 'text' else {'type': 'image', 'mimeType': c.get('mimeType'), 'b64_bytes': len(c.get('data', ''))} for c in r['content']]}
def image(r):
    return next((c for c in r['content'] if c.get('type') == 'image'), None)
def jpeg_size(b64):
    b = base64.b64decode(b64); assert b[:2] == b'\xff\xd8', 'not a JPEG'
    i = 2
    while i < len(b):
        assert b[i] == 0xFF; m = b[i + 1]; n = int.from_bytes(b[i + 2:i + 4], 'big')
        if m in (0xC0, 0xC1, 0xC2): return int.from_bytes(b[i + 7:i + 9], 'big'), int.from_bytes(b[i + 5:i + 7], 'big')
        i += 2 + n
    raise AssertionError('no SOF')
def sips_size(b64, name):
    """Real dimensions through macOS sips (independent of the JPEG parser above)."""
    path = f'{OUT}/{name}.jpg'; open(path, 'wb').write(base64.b64decode(b64))
    out = subprocess.check_output(['/usr/bin/sips', '-g', 'pixelWidth', '-g', 'pixelHeight', path], text=True)
    vals = {l.split(':')[0].strip(): int(l.split(':')[1]) for l in out.splitlines() if ':' in l}
    return vals['pixelWidth'], vals['pixelHeight']

_focus = None; _focus_lock = threading.Lock()
def desktop():
    """Desktop focus state from ONE long-lived /tmp/freddai-focus-state --serve process. Spawning it per sample
    exhausts the system tccd's file descriptors and makes the helper report Screen Recording as missing."""
    global _focus
    with _focus_lock:
        if _focus is None or _focus.poll() is not None:
            _focus = subprocess.Popen(['/tmp/freddai-focus-state', '--serve'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            atexit.register(_focus.kill)
        _focus.stdin.write('\n'); _focus.stdin.flush()
        line = _focus.stdout.readline()
        if not line: raise RuntimeError('freddai-focus-state --serve closed stdout (rebuild /tmp/freddai-focus-state from scripts/tests/computer-use-focus-state.swift)')
        return json.loads(line)
def activate(pid):
    try: return subprocess.run(['/tmp/freddai-activate', str(pid)], capture_output=True, text=True, timeout=5).stdout.strip()
    except Exception as e: return f'error {e}'

def launch_fixture(*flags, wait=1.6):
    # FREDDAI_FIXTURE_BIN: run another fixture build (A/B comparisons) without replacing the shared /tmp/freddai-fixture.
    f = subprocess.Popen([os.environ.get('FREDDAI_FIXTURE_BIN', '/tmp/freddai-fixture'), *flags], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    _fixtures.append(f)
    path = f'{OUT}/state-{f.pid}.json'
    if os.path.exists(path): os.remove(path)
    t = time.time()
    while time.time() - t < 8 and not os.path.exists(path): time.sleep(0.1)
    time.sleep(wait)
    return f
def state(f):
    for _ in range(5):
        try: return json.load(open(f'{OUT}/state-{f.pid}.json'))
        except Exception: time.sleep(0.05)
    raise RuntimeError('no fixture state')
def settle_state(f, key=None, want=None, timeout=2.0):
    """Fixture state after its 100 ms publisher has caught up (optionally until key==want)."""
    t = time.time()
    while True:
        time.sleep(0.15); s = state(f)
        if key is None or s.get(key) == want or time.time() - t > timeout: return s
def stop(f):
    try: f.kill(); f.wait(timeout=3)
    except Exception: pass

def window_for(h, f, title=None):
    for _ in range(10):
        ws = ok_meta(h.call('computer_windows'))
        w = next((w for w in ws if w['pid'] == f.pid and (title is None or w['title'] == title)), None)
        if w: return w
        time.sleep(0.3)
    raise RuntimeError('fixture window not found')
def observe(h, w, **kw):
    kw.setdefault('interactive_only', False); kw.setdefault('max_nodes', 500)
    r = h.call('computer_observe', window_id=w['window_id'], **kw)
    return r, ok_meta(r)
def find(o, **want):
    for e in o['elements']:
        if all(e.get(k) == v for k, v in want.items()): return e
    return None
def center(e):
    b = e['bounds']; return round(b['x'] + b['width'] / 2), round(b['y'] + b['height'] / 2)
def values(o): return [e.get('value') for e in o['elements'] if e.get('value')]
