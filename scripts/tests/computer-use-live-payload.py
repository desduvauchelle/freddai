"""Payload/timing comparison of computer_observe / computer_action between two helper builds (before = 0.6.0 from HEAD, after = current).
Disposable fixture only, background mode, --no-activate. Prints a table of real byte counts and wall-clock times.
Usage: python3 scripts/tests/computer-use-live-payload.py <after-helper> [<before-helper>]"""
import importlib.util, json, os, statistics, sys, time
spec = importlib.util.spec_from_file_location('lib', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'computer-use-live-lib.py'))
L = importlib.util.module_from_spec(spec); spec.loader.exec_module(L)
after_bin = sys.argv[1]; before_bin = sys.argv[2] if len(sys.argv) > 2 else None
REPS = 3
rows = []
def row(*a): rows.append(a); print(*a, flush=True)
def med(xs): return round(statistics.median(xs))
def measure_observe(h, w, **kw):
    b64s, totals, walls, mime, dims = [], [], [], None, None
    for _ in range(REPS):
        t = time.time(); r = h.call('computer_observe', window_id=w['window_id'], **kw); walls.append((time.time() - t) * 1000)
        img = L.image(r); m = L.meta(r)
        b64s.append(len(img['data'])); totals.append(h.last_bytes); mime = img['mimeType']; dims = (m.get('width'), m.get('height'))
        if 'region_image_width' in m: dims = (m['region_image_width'], m['region_image_height'])
    return dict(mime=mime, dims=dims, b64=med(b64s), total=med(totals), ms=med(walls))
results = {}
for label, flags in (('normal fixture (440x240 pt)', []), ('--large fixture (1500x640 pt)', ['--large'])):
    for name, binary in (('before', before_bin), ('after', after_bin)):
        if not binary: continue
        h = L.Helper(binary); f = L.launch_fixture('--no-activate', *flags)
        try:
            w = L.window_for(h, f)
            results[(label, name)] = measure_observe(h, w)
            if name == 'after' and flags:
                r = h.call('computer_observe', window_id=w['window_id']); m = L.meta(r)
                reg = {'x': 0, 'y': 40, 'width': 260, 'height': 120}
                results[(label, 'after region')] = measure_observe(h, w, region=reg)
        finally: h.close(); L.stop(f)
print('\nobserve (default args), median of', REPS)
print('| fixture | build | image | px | base64 bytes | whole result bytes | wall ms |')
print('|---|---|---|---|---|---|---|')
for (label, name), v in results.items():
    print(f"| {label} | {name} | {v['mime']} | {v['dims'][0]}x{v['dims'][1]} | {v['b64']} | {v['total']} | {v['ms']} |")
# batch vs three singles (press Increment x3), per build that supports it
print('\n3 x press Increment: one batch vs three single actions, median of', REPS)
print('| build | form | results | total bytes | wall ms |')
print('|---|---|---|---|---|')
def singles(h, w, n=3):
    r = h.call('computer_observe', window_id=w['window_id']); o = L.meta(r); total = 0; t = time.time()
    for _ in range(n):
        inc = next(e for e in o['elements'] if e.get('AXTitle') == 'Increment')
        r = h.call('computer_action', observation=o['observation'], action='press', element=inc['id']); total += h.last_bytes; o = L.ok_meta(r)
    return total, (time.time() - t) * 1000, o
for name, binary in (('before', before_bin), ('after', after_bin)):
    if not binary: continue
    tots, walls = [], []
    for _ in range(REPS):
        h = L.Helper(binary); f = L.launch_fixture('--no-activate')
        try:
            w = L.window_for(h, f); t, ms, _ = singles(h, w); tots.append(t); walls.append(ms)
            assert L.settle_state(f)['count'] == 3
        finally: h.close(); L.stop(f)
    print(f'| {name} | 3 single actions | 3 | {med(tots)} | {med(walls)} |')
tots, walls = [], []
for _ in range(REPS):
    h = L.Helper(after_bin); f = L.launch_fixture('--no-activate')
    try:
        w = L.window_for(h, f); r = h.call('computer_observe', window_id=w['window_id']); o = L.meta(r)
        inc = next(e for e in o['elements'] if e.get('AXTitle') == 'Increment')
        t = time.time(); r = h.call('computer_action', observation=o['observation'], actions=[{'action': 'press', 'element': inc['id']}] * 3); ms = (time.time() - t) * 1000
        m = L.ok_meta(r); assert m['completed'] == 3 and L.settle_state(f)['count'] == 3, m.get('error')
        tots.append(h.last_bytes); walls.append(ms)
    finally: h.close(); L.stop(f)
print(f'| after | 1 batch of 3 | 1 | {med(tots)} | {med(walls)} |')
L.kill_all()
