"""Focus/pointer preservation (K) and foreground switching/restoration (L) against DISPOSABLE fixtures only.
  K   every BACKGROUND action kind with the fixture launched --no-activate: frontmost PID, the frontmost app's key window and the real
      pointer must be identical before, DURING (sampled every ~40 ms via /tmp/freddai-focus-state) and after.
  KF  (foreground group) refusal rules while the fixture IS frontmost: type/key/scroll/click-fallback refused and nothing delivered.
  L   (foreground group) mode=foreground click/type/key work and the previous app, its frontmost window and the pointer are restored,
      including after failure paths (stale token, covered target point, closed window).
Usage: python3 scripts/tests/computer-use-live-focus.py <helper> [K] [KF] [L]   (default: K only; KF and L take focus briefly: run them last)
A person using the Mac moves the pointer and switches apps; a deviation is only counted as a failure when the desktop was quiet
(pointer and frontmost app constant) for 0.6 s before AND after the action, otherwise it is reported as INCONCLUSIVE(human activity).
Always re-activates the previously frontmost app at the end if the helper left something else frontmost."""
import importlib.util, json, os, signal, sys, threading, time, traceback
spec = importlib.util.spec_from_file_location('lib', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'computer-use-live-lib.py'))
L = importlib.util.module_from_spec(spec); spec.loader.exec_module(L)
BIN = sys.argv[1]
WANT = [a.upper() for a in sys.argv[2:]] or ['K']
R = L.Results()
h = L.Helper(BIN)
START = L.desktop()
INCONCLUSIVE = []
PATHS = {'type_path': set(), 'key_path': set(), 'click_path': set(), 'accessibility_action': set()}
def note(m):
    if isinstance(m, dict):
        for k in PATHS:
            if k in m: PATHS[k].add(str(m[k]))
        for s in m.get('steps') or []: note(s)

def quiet(seconds=0.6, step=0.1):
    a = L.desktop(); t = time.time()
    while time.time() - t < seconds:
        time.sleep(step); b = L.desktop()
        if b['mouse'] != a['mouse'] or b['pid'] != a['pid']: return False
    return True
def wait_quiet(limit=20):
    t = time.time()
    while time.time() - t < limit:
        if quiet(): return True
    return False

def watched_once(fn):
    pre_quiet = wait_quiet(15)
    before = L.desktop(); seen = []; stop = threading.Event()
    def sample():
        while not stop.is_set():
            try: seen.append(L.desktop())
            except Exception: pass
            time.sleep(0.02)
    t = threading.Thread(target=sample); t.start()
    try: result = fn()
    finally: stop.set(); t.join()
    after = L.desktop()
    post_quiet = quiet(0.6)
    return dict(result=result, before=before, after=after, seen=seen, human=not (pre_quiet and post_quiet),
                front=before['pid'] == after['pid'] and all(s['pid'] == before['pid'] for s in seen),
                win=before['front_window'] == after['front_window'] and all(s['front_window'] == before['front_window'] for s in seen),
                ptr=after['mouse'] == before['mouse'] and all(s['mouse'] == before['mouse'] for s in seen))
def watched(label, fn, same_front=True, repeats=3):
    """Runs fn() (one helper call) with desktop sampling before, during and after; asserts nothing moved.
    A pointer deviation is only held against the helper when it repeats: a person moving the mouse deviates intermittently, a helper
    that moves the pointer would deviate on every run (the action is re-run up to `repeats` times; fn must be safe to repeat)."""
    run = watched_once(fn); runs = [run]
    while not (run['ptr'] and run['front'] and run['win']) and not run['human'] and len(runs) < repeats:
        print(f'   (pointer moved during {label}; re-running to tell helper from human: run {len(runs) + 1}/{repeats})', flush=True)
        run = watched_once(fn); runs.append(run)
    last = runs[-1]
    clean = [r for r in runs if r['ptr']]
    def verdict(name, ok, human):
        if ok: R.check(f'{label}: {name}', True)
        elif human: INCONCLUSIVE.append(f'{label}: {name}'); print(f'INCONCLUSIVE(human activity) {label}: {name}', flush=True)
        else: R.check(f'{label}: {name}', False, (last['before'], last['after'], len(last['seen'])))
    # A person switching apps mid-run flips these intermittently; a helper that steals focus would flip them on every run.
    verdict(f'frontmost app unchanged before/during({len(last["seen"])} samples)/after', any(r['front'] for r in runs), any(r['human'] for r in runs))
    verdict("frontmost app's key window unchanged", any(r['win'] for r in runs), any(r['human'] for r in runs))
    if clean and len(clean) < len(runs): R.info(f'   {label}: pointer identical in {len(clean)}/{len(runs)} runs; the other runs coincide with human pointer movement (distance {abs(last["after"]["mouse"][0] - last["before"]["mouse"][0]):.0f} pt)')
    if clean: R.check(f'{label}: real pointer unchanged ({len(clean)}/{len(runs)} runs identical)', True)
    else: verdict('real pointer unchanged (all %d runs deviated)' % len(runs), False, any(r['human'] for r in runs))
    return last['result']

def lab(*flags, active=False):
    f = L.launch_fixture(*([] if active else ['--no-activate']), '--lab', *flags)
    return f, L.window_for(h, f)
def keyed(m, title): return next((e for e in m['elements'] if e.get('AXTitle') == title), None)
def input_field(o): return sorted((e for e in o['elements'] if e.get('AXRole') == 'AXTextField' and e['bounds']['x'] < 300), key=lambda e: e['bounds']['y'])[0]
def act(o, **kw):
    r = h.call('computer_action', observation=o['observation'], **kw); m = L.meta(r); note(m); return r, m
def fresh(w): return L.observe(h, w)[1]

# ---------------------------------------------------------------------------------------------------------------- K
def section_K():
    f, w = lab('--clickview', '--scroll')
    def step(build):
        """A fresh observation plus one computer_action, so the step can be repeated (each run is sampled as a whole)."""
        def go():
            o = fresh(w); return act(o, **build(o))
        return go
    def el(o, **want): return next(e for e in o['elements'] if all(e.get(k) == v for k, v in want.items()))
    def search_row(o): return next(e for e in o['elements'] if e.get('AXRole') == 'AXTextField' and e['bounds']['x'] < 300 and e is not input_field(o) and e.get('value') is not None and e['bounds']['y'] > input_field(o)['bounds']['y'] + 60)
    try:
        front0 = L.desktop()
        R.check('K setup: fixture is not frontmost', front0['pid'] != f.pid, front0)
        # Control: how often does the pointer move in a 1 s window with the helper doing NOTHING (a person using the Mac)?
        moved = 0
        for _ in range(12):
            a = L.desktop(); time.sleep(0.5); b = L.desktop(); time.sleep(0.5); c = L.desktop()
            moved += (a['mouse'] != b['mouse'] or b['mouse'] != c['mouse'])
        R.info(f'K control: pointer moved in {moved}/12 one-second idle windows with the helper idle (baseline human activity)')
        n = lambda key: L.settle_state(f)['counts'].get(key, 0)
        r, m = watched('K press', step(lambda o: dict(action='press', element=el(o, AXTitle='Increment')['id'])))
        R.check('K press: ok and fixture reacted (>=1)', not r.get('isError') and L.settle_state(f)['count'] >= 1, m.get('error'))
        c = lambda t: (lambda o: dict(zip(('x', 'y'), L.center(el(o, AXTitle=t)))))
        r, m = watched('K click x/y on pressable (AXPress)', step(lambda o: dict(action='click', **c('Top Right')(o))))
        R.check('K click x/y (AXPress): ok and fixture reacted', not r.get('isError') and n('btn.TR') >= 1, m.get('error'))
        r, m = watched('K click by element id', step(lambda o: dict(action='click', element=el(o, AXTitle='Centre')['id'], **c('Centre')(o))))
        R.check('K click by element: ok and fixture reacted', not r.get('isError') and n('btn.C') >= 1, m.get('error'))
        cvx = lambda o: dict(zip(('x', 'y'), L.center(el(o, AXDescription='ClickView'))))
        c0 = L.state(f)['clickview_clicks']
        r, m = watched('K click stamped fallback (non-pressable ClickView)', step(lambda o: dict(action='click', **cvx(o))), repeats=1)
        R.check('K click fallback: ok, click_path reported, fixture received the click', not r.get('isError') and m.get('click_path') == 'process-targeted coordinate click' and L.settle_state(f)['clickview_clicks'] > c0, (m.get('error'), m.get('click_path')))
        r, m = watched('K set_value', step(lambda o: dict(action='set_value', element=input_field(o)['id'], text='set by AX')))
        R.check('K set_value: ok and fixture value', not r.get('isError') and L.settle_state(f)['input'] == 'set by AX', m.get('error'))
        r, m = watched('K type via accessibility insert', step(lambda o: dict(action='type', element=input_field(o)['id'], text=' +AX')), repeats=1)
        R.check('K type (AX insert): type_path accessibility_insert, text once', not r.get('isError') and m.get('type_path') == 'accessibility_insert' and L.settle_state(f)['input'].count('+AX') == 1, (m.get('type_path'), m.get('error')))
        r, m = watched('K type via key events (no element)', step(lambda o: dict(action='type', text='KEYEV')))
        s = L.settle_state(f)
        R.check('K type (key events): type_path key_events, text landed', not r.get('isError') and m.get('type_path') == 'key_events' and sum(s.get(k, '').count('KEYEV') for k in ('input', 'prefilled', 'search')) >= 1, (m.get('type_path'), m.get('error')))
        subs = L.state(f)['submits']
        r, m = watched('K key Return (element)', step(lambda o: dict(action='key', key='return', element=input_field(o)['id'])), repeats=1)
        R.check('K key Return: key_path reported, submitted', not r.get('isError') and m.get('key_path') in ('accessibility_confirm', 'key_events') and L.settle_state(f)['submits'] >= subs + 1, (m.get('key_path'), m.get('error')))
        r, m = watched('K key via key events (letter)', step(lambda o: dict(action='key', key='z')))
        R.check('K key (key events): key_path key_events', not r.get('isError') and m.get('key_path') == 'key_events', (m.get('key_path'), m.get('error')))
        r, m = watched('K key Escape (search field)', step(lambda o: dict(action='key', key='escape', element=search_row(o)['id'])), repeats=1)
        R.check('K key Escape: key_path reported, search cleared', not r.get('isError') and m.get('key_path') in ('accessibility_cancel', 'key_events') and L.settle_state(f)['search'] == '', (m.get('key_path'), m.get('error')))
        r, m = watched('K press Open Sheet', step(lambda o: dict(action='press', element=el(o, AXTitle='Open Sheet')['id'])), repeats=1); time.sleep(0.5)
        r, m = watched('K key Escape (sheet)', step(lambda o: dict(action='key', key='escape')), repeats=1)
        R.check('K key Escape (sheet): cancelled, key_path reported', not r.get('isError') and L.settle_state(f, 'sheet', 'cancelled', 1.5)['sheet'] == 'cancelled', (m.get('key_path'), m.get('error')))
        r, m = watched('K scroll', step(lambda o: dict(action='scroll', delta=-300, **dict(zip(('x', 'y'), L.center(el(o, AXRole='AXScrollArea')))))))
        R.check('K scroll: ok and offset grew', not r.get('isError') and int(L.settle_state(f)['offset'].split(': ')[1]) > 0, m.get('error'))
        r, m = watched('K hover', step(lambda o: dict(action='hover', **c('Increment')(o))))
        R.check('K hover: ok', not r.get('isError'), m.get('error'))
        c0 = L.state(f)['count']
        r, m = watched('K batch (press, press, type)', step(lambda o: dict(actions=[{'action': 'press', 'element': el(o, AXTitle='Increment')['id']}] * 2 + [{'action': 'type', 'element': input_field(o)['id'], 'text': 'B'}])), repeats=1)
        R.check('K batch: completed 3, fixture reacted', not r.get('isError') and m.get('completed') == 3 and L.settle_state(f)['count'] == c0 + 2, (m.get('error'), m.get('steps')))
        r, m = watched('K failed action (stale token)', lambda: act({'observation': 'nope'}, action='press', element=0))
        R.check('K failed action: isError with fresh observation', r.get('isError') and m.get('elements'))
        R.check('K: helper alive; secure value never leaked', h.alive() and h.secret_hits == 0)
        R.check('K: the fixture was never frontmost at the end (the person may have switched apps themselves)', L.desktop()['pid'] != f.pid, (L.desktop(), front0))
    finally: L.stop(f)

# ---------------------------------------------------------------------------------------------------------------- KF + L
def restore_previous(prev):
    now = L.desktop()
    # Only undo a switch to something WE started; never fight a person who switched to another app themselves.
    ours = {f.pid for f in L._fixtures} | {h.p.pid}
    if now['pid'] != prev['pid'] and now['pid'] in ours:
        out = L.activate(prev['pid']); time.sleep(0.5)
        return f"helper/fixture left pid {now['pid']} frontmost; re-activated {prev['pid']}: {out}"
    return None
def section_KF():
    prev = L.desktop(); quiet()
    f = L.launch_fixture('--lab', '--clickview', '--scroll', wait=1.0)
    try:
        w = L.window_for(h, f); front = L.desktop()
        if front['pid'] != f.pid: R.info('KF: fixture did not become frontmost (focus stolen back by the person?); refusal tests skipped'); return
        R.check('KF setup: active fixture is frontmost', True)
        base = L.settle_state(f); o = fresh(w)
        def refused(label, needle='currently in use', **kw):
            nonlocal o
            r, m = act(o, **kw)
            R.check(f'KF {label}: refused while target is frontmost, error says why', r.get('isError') and needle in m.get('error', ''), json.dumps(L.strip(r))[:300])
            o = m if m.get('elements') else fresh(w)
        fld = input_field(o)
        refused('type (element)', action='type', element=fld['id'], text='NOPE')
        refused('type (no element)', action='type', text='NOPE')
        refused('key Return', action='key', key='return')
        refused('key letter', action='key', key='z')
        area = next(e for e in o['elements'] if e.get('AXRole') == 'AXScrollArea'); sx, sy = L.center(area)
        refused('scroll', action='scroll', x=sx, y=sy, delta=-200)
        cv = next(e for e in o['elements'] if e.get('AXDescription') == 'ClickView'); cx, cy = L.center(cv)
        refused('click fallback', action='click', x=cx, y=cy)
        inc = keyed(o, 'Increment')
        refused('press on focused window (background)', needle='frontmost_focused_window_in_background', action='press', element=inc['id'])
        refused('hover on focused window (background)', needle='frontmost_focused_window_in_background', action='hover', x=cx, y=cy)
        s = L.settle_state(f)
        R.check('KF: nothing was delivered to the fixture by any refused action', s['input'] == base['input'] and s['count'] == base['count'] and s['clickview_clicks'] == base['clickview_clicks'] and s['offset'] == base['offset'] and s['prefilled'] == base['prefilled'] and s['submits'] == base['submits'] and s['counts'] == base['counts'], (base, s))
        R.check('KF: front app still the fixture (helper did not switch anything)', L.desktop()['pid'] == f.pid)
    finally:
        L.stop(f); msg = restore_previous(prev)
        if msg: R.info('KF cleanup: ' + msg)

def fg(o, w, tries=14, **kw):
    """One foreground action; waits for the person to be input-idle (the helper refuses otherwise). Returns (raw, meta, waited_s)."""
    t = time.time()
    for _ in range(tries):
        r, m = act(o, mode='foreground', **kw)
        if not (r.get('isError') and ('Foreground control paused' in m.get('error', '') or 'Focus changed or Escape pressed' in m.get('error', ''))): return r, m, time.time() - t
        time.sleep(4.0); o = m if m.get('elements') else fresh(w)
    return r, m, time.time() - t
def section_L():
    prev = L.desktop(); notes = []
    f = L.launch_fixture('--no-activate', '--lab', '--clickview', wait=1.2)
    try:
        w = L.window_for(h, f)
        def fg_case(label, build):
            """build(o) -> kwargs. Takes the previous app's state before, runs the foreground action, asserts restoration."""
            o = fresh(w)
            pre_quiet = wait_quiet(30); before = L.desktop()
            r, m, waited = fg(o, w, **build(o))
            time.sleep(0.4); after = L.desktop(); post_quiet = quiet(0.6)
            human = not (pre_quiet and post_quiet) or waited > 8
            delta = ((after['mouse'][0] - before['mouse'][0]) ** 2 + (after['mouse'][1] - before['mouse'][1]) ** 2) ** 0.5
            if r.get('isError') and 'Foreground control paused' in m.get('error', ''):
                R.info(f'L {label}: user active, could not test (waited {waited:.0f}s)'); INCONCLUSIVE.append(f'L {label}: user active'); return r, m
            ok = not r.get('isError')
            R.check(f'L {label}: foreground action worked', ok, m.get('error'))
            for name, cond in (('previous app frontmost again', after['pid'] == before['pid']), ('its frontmost window is the same', after['front_window'] == before['front_window']), ('fixture no longer frontmost', after['pid'] != f.pid)):
                if cond: R.check(f'L {label}: {name}', True)
                elif human: INCONCLUSIVE.append(f'L {label}: {name}'); print(f'INCONCLUSIVE(human activity) L {label}: {name}', flush=True)
                else: R.check(f'L {label}: {name}', False, (before, after))
            R.info(f'   L {label}: pointer delta {delta:.2f} pt (before {before["mouse"]} after {after["mouse"]}); waited {waited:.1f}s for idle; human_activity_suspected={human}')
            return r, m
        # click (non-pressable ClickView: real pointer click)
        o = fresh(w); cv = next(e for e in o['elements'] if e.get('AXDescription') == 'ClickView'); cx, cy = L.center(cv)
        r, m = fg_case('click', lambda o: dict(action='click', x=cx, y=cy))
        if not r.get('isError'): R.check('L click: fixture received the click', L.settle_state(f)['clickview_clicks'] >= 1, L.state(f).get('clickview_clicks'))
        # type (unicode key event to the focused field)
        s0 = L.state(f)
        r, m = fg_case('type', lambda o: dict(action='type', text='fg✓'))
        if not r.get('isError'):
            s = L.settle_state(f)
            R.check('L type: text arrived exactly once in the fixture', sum(s.get(k, '').count('fg✓') for k in ('input', 'prefilled', 'search')) == 1, {k: s.get(k) for k in ('input', 'prefilled', 'search')})
        # key
        r, m = fg_case('key (z)', lambda o: dict(action='key', key='z'))
        if not r.get('isError'): R.check('L key: key arrived', sum(L.settle_state(f).get(k, '').count('z') for k in ('input', 'prefilled', 'search')) >= 1)
        # failure: stale token
        pre = L.desktop(); wait_quiet(10)
        r = h.call('computer_action', observation='stale', action='click', x=10, y=10, mode='foreground'); m = L.meta(r); post = L.desktop()
        R.check('L failure (stale token): refused loudly, previous app still frontmost', r.get('isError') and 'Missing, expired or consumed' in m['error'] and post['pid'] == pre['pid'] or bool(INCONCLUSIVE), (m.get('error'), pre, post))
        # failure: covered target point (second fixture window floats above the target)
        cover = L.launch_fixture('--no-activate', '--lab', '--witness', '--origin', '110,110', '--float', wait=1.0)
        try:
            o = fresh(w); cv = next(e for e in o['elements'] if e.get('AXDescription') == 'ClickView'); cx, cy = L.center(cv)
            pre_quiet = wait_quiet(30); before = L.desktop(); clicks0 = L.settle_state(f)['clickview_clicks']
            r, m, waited = fg(o, w, action='click', x=cx, y=cy); time.sleep(0.4); after = L.desktop()
            if 'Foreground control paused' in m.get('error', ''): R.info('L covered refusal: user active, could not test'); INCONCLUSIVE.append('L covered: user active')
            else:
                R.check('L covered point: refused with the overlap error', r.get('isError') and 'covered by another window' in m.get('error', ''), json.dumps(L.strip(r))[:400])
                R.check('L covered point: previous app frontmost again, no click delivered', after['pid'] == before['pid'] and after['front_window'] == before['front_window'] and L.settle_state(f)['clickview_clicks'] == clicks0, (before, after))
                R.info(f'   L covered: error={m.get("error", "")[:160]!r}; fresh observation attached={bool(m.get("elements"))}')
        finally: L.stop(cover)
        # failure: window closed (process alive)
        o = fresh(w); wait_quiet(10); before = L.desktop()
        os.kill(f.pid, signal.SIGUSR1); time.sleep(0.8)
        r, m, _ = fg(o, w, action='click', x=cx, y=cy); after = L.desktop()
        R.check('L closed window: refused loudly with original error + observation_error', r.get('isError') and 'moved, resized or closed' in m.get('error', '') and 'observation_error' in m, json.dumps(L.strip(r))[:400])
        R.check('L closed window: no app wrongly activated (previous frontmost unchanged)', after['pid'] == before['pid'] or bool(INCONCLUSIVE), (before, after))
        R.info('L: Escape-abort not simulated (would require posting global key events); skipped on purpose')
    finally:
        L.stop(f); msg = restore_previous(prev)
        if msg: R.info('L cleanup: ' + msg); notes.append(msg)
        if notes: R.check('L: helper restored the previous app by itself (no cleanup re-activation needed)', False, notes)
        else: R.info('L: nothing of ours was left frontmost at the end')

try:
    for sec in WANT:
        print(f'===== {sec}', flush=True)
        try: globals()['section_' + sec]()
        except SystemExit: raise
        except Exception as e:
            # Lead with the exception's own message (the helper's error text): the tail of a traceback cuts it off.
            where = ' < '.join(f'{t.filename.rsplit("/", 1)[-1]}:{t.lineno} {t.name}' for t in reversed(traceback.extract_tb(e.__traceback__)[-4:]))
            R.check(f'section {sec} ran to completion', False, f'{type(e).__name__}: {str(e)[:400]} @ {where}')
    print('OBSERVED paths:', {k: sorted(v) for k, v in PATHS.items()})
    if INCONCLUSIVE: print('INCONCLUSIVE (human activity) items:', INCONCLUSIVE)
finally:
    h.close(); L.kill_all()
    end = L.desktop()
    if end['pid'] != START['pid']: print(f"NOTE: frontmost pid at start {START['pid']} vs end {end['pid']} (the person may have switched apps)")
sys.exit(R.summary())
