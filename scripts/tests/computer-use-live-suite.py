"""Live checks of the computer-use helper (0.8.0 changes) against DISPOSABLE fixture windows only. Background mode only:
the fixtures are launched --no-activate, so the person's frontmost app is never touched (the focus harness computer-use-live-focus.py
covers focus/pointer preservation and the foreground group).
Sections: B scaled clicks, C zoom, D batches, E typing, F return/escape, G settling, H ordering, I failure handling.
Usage: python3 scripts/tests/computer-use-live-suite.py <helper-binary> [B C D ...]   (default: all)
Needs /tmp/freddai-fixture, /tmp/freddai-focus-state, /tmp/freddai-activate (see computer-use-live-lib.py). Artefacts in /tmp/cu-live/."""
import importlib.util, json, os, signal, statistics, sys, time, traceback
spec = importlib.util.spec_from_file_location('lib', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'computer-use-live-lib.py'))
L = importlib.util.module_from_spec(spec); spec.loader.exec_module(L)
BIN = sys.argv[1]
WANT = [a.upper() for a in sys.argv[2:]] or list('BCDEFGHI')
R = L.Results()
h = L.Helper(BIN)
OBSERVED = {'type_path': set(), 'key_path': set(), 'click_path': set(), 'accessibility_action': set()}
def note_paths(m):
    for k in OBSERVED:
        if isinstance(m, dict) and k in m: OBSERVED[k].add(str(m[k]))
    for s in (m.get('steps') or []) if isinstance(m, dict) else []: note_paths(s)

def desk_before_after():
    return L.desktop()

def act(o, **kw):
    """One computer_action; returns (raw result, parsed first text block)."""
    r = h.call('computer_action', observation=o['observation'], **kw)
    m = L.meta(r); note_paths(m)
    return r, m
def input_field(o): return sorted((e for e in o['elements'] if e.get('AXRole') == 'AXTextField' and e['bounds']['x'] < 300), key=lambda e: e['bounds']['y'])[0]
def secure_field(o): return next(e for e in o['elements'] if e.get('AXRole') == 'AXTextField' and e['bounds']['x'] > 250)
def keyed(m, title): return next((e for e in m['elements'] if e.get('AXTitle') == title), None)
def lab(*flags, large=False):
    f = L.launch_fixture('--no-activate', '--lab', *(['--large'] if large else []), *flags)
    return f, L.window_for(h, f)
def counters(s): return {**s['counts'], 'count': s['count'], 'submits': s['submits']}

# ---------------------------------------------------------------------------------------------------------------- B
def section_B():
    for large in (True, False):
        f, w = lab(large=large)
        try:
            r, o = L.observe(h, w)
            scale = o['image_scale']
            R.info(f"B large={large}: image {o['width']}x{o['height']} image_scale={scale}")
            R.check(f'B[{"scaled" if large else "scale1"}]: image_scale {"<1" if large else "==1"}', (scale < 1) if large else (scale == 1), scale)
            R.check(f'B[{"scaled" if large else "scale1"}]: image long edge <= 1280', max(o['width'], o['height']) <= 1280)
            targets = [('Increment', 'count'), ('Top Right', 'btn.TR'), ('Bottom Right', 'btn.BR'), ('Centre', 'btn.C')]
            for title, key in targets:
                before = counters(L.state(f))
                row = keyed(o, title); x, y = L.center(row)
                r2, m = act(o, action='click', x=x, y=y)
                tag = f'B[{"scaled" if large else "scale1"}] click at centre of "{title}" ({x},{y})'
                if not R.check(tag + ': ok', not r2.get('isError'), json.dumps(L.strip(r2))[:500]):
                    r, o = L.observe(h, w); continue
                s = L.settle_state(f, 'count' if key == 'count' else None, None, 0.0) if False else L.settle_state(f)
                after = counters(s)
                delta = {k: after.get(k, 0) - before.get(k, 0) for k in set(after) | set(before) if after.get(k, 0) != before.get(k, 0)}
                R.check(tag + ': only that control reacted (+1)', delta == {key: 1}, delta)
                R.info(f'   {title}: accessibility_action={m.get("accessibility_action")} click_path={m.get("click_path")} stale_guard={m.get("stale_guard")}')
                o = m
            # coordinates just outside the image are rejected during validation and do not consume the token
            r, o = L.observe(h, w)
            before = L.state(f); wd, ht = o['width'], o['height']
            for label, (x, y) in {'x == width': (wd, 10), 'y == height': (10, ht), 'x == -1': (-1, 10), 'far outside': (wd + 500, ht + 500)}.items():
                r2 = h.call('computer_action', observation=o['observation'], action='click', x=x, y=y)
                msg = L.meta(r2).get('error', '')
                R.check(f'B[{"scaled" if large else "scale1"}] outside ({label}) rejected', r2.get('isError') and 'inside the screenshot' in msg and 'observation' not in L.meta(r2), msg)
            row = keyed(o, 'Increment'); x, y = L.center(row)
            r2, m = act(o, action='click', x=x, y=y)
            R.check(f'B[{"scaled" if large else "scale1"}] same token still works after rejected coordinates', not r2.get('isError'), m.get('error'))
            R.check('   ... and the fixture saw exactly one more increment', L.settle_state(f)['count'] == before['count'] + 1)
        finally: L.stop(f)

# ---------------------------------------------------------------------------------------------------------------- C
def inter(b, reg): return b['x'] < reg['x'] + reg['width'] and b['x'] + b['width'] > reg['x'] and b['y'] < reg['y'] + reg['height'] and b['y'] + b['height'] > reg['y']
def section_C():
    f, w = lab(large=True)
    try:
        rfull, full = L.observe(h, w)
        inc = keyed(full, 'Increment'); b = inc['bounds']
        reg = {'x': b['x'] - 20, 'y': b['y'] - 20, 'width': b['width'] + 40, 'height': b['height'] + 40}
        rz, z = L.observe(h, w, region=reg)
        img = L.image(rz)
        sw, sh = L.sips_size(img['data'], 'region-main'); jw, jh = L.jpeg_size(img['data'])
        R.info(f"C region {reg}: returned image {sw}x{sh} (sips) {jw}x{jh} (SOF); reported {z['region_image_width']}x{z['region_image_height']} zoom={z['region_zoom']}; full image {full['width']}x{full['height']} scale {full['image_scale']}")
        R.check('C: image dimensions (sips and JPEG header) equal region_image_width/height', (sw, sh) == (jw, jh) == (z['region_image_width'], z['region_image_height']), (sw, sh, jw, jh, z['region_image_width'], z['region_image_height']))
        R.check('C: region is a crop (image smaller than the full image)', sw < full['width'] and sh < full['height'])
        # px-per-control: width of the control in the zoomed image vs in the full image
        zoomed = b['width'] * sw / reg['width']
        R.check(f'C: control is larger in the zoomed image than in the full image ({zoomed:.1f}px vs {b["width"]}px)', zoomed > b['width'], (zoomed, b['width']))
        R.check('C: region echoed', z['region'] == reg, z.get('region'))
        fullrows = {e['id']: e for e in full['elements'] if 'bounds' in e}
        zrows = {e['id']: e for e in z['elements']}
        expect_ids = {i for i, e in fullrows.items() if inter(e['bounds'], reg)}
        R.check('C: rows are exactly the ones intersecting the region', set(zrows) == expect_ids, (sorted(set(zrows) ^ expect_ids), len(zrows)))
        R.check('C: fewer rows than the full observation', len(zrows) < len(full['elements']), (len(zrows), len(full['elements'])))
        R.check('C: bounds identical to the full observation (full-window space)', all(zrows[i]['bounds'] == fullrows[i]['bounds'] for i in zrows))
        R.check('C: ids stable vs the full observation (same element per id)', all(zrows[i].get('AXTitle') == fullrows[i].get('AXTitle') and zrows[i]['AXRole'] == fullrows[i]['AXRole'] for i in zrows))
        before = L.state(f)['count']
        row = next(e for e in z['elements'] if e.get('AXTitle') == 'Increment')
        r2, m = act(z, action='press', element=row['id'])
        R.check('C: press via region observation token + row id works', not r2.get('isError') and L.settle_state(f)['count'] == before + 1, json.dumps(L.strip(r2))[:300])
        R.check('C: action result after a region observation is a full-window observation', 'region' not in m and m['width'] == full['width'])
        # edge-touching region: extends past the bottom-right corner, clamped
        W, H = full['width'], full['height']
        rz, z = L.observe(h, w, region={'x': W - 150, 'y': H - 80, 'width': 400, 'height': 400})
        img = L.image(rz); sw, sh = L.sips_size(img['data'], 'region-edge')
        R.check('C edge: clamped to image edge', z['region'] == {'x': W - 150, 'y': H - 80, 'width': 150, 'height': 80}, z.get('region'))
        R.check('C edge: image dims match metadata', (sw, sh) == (z['region_image_width'], z['region_image_height']), (sw, sh, z['region_image_width'], z['region_image_height']))
        R.check('C edge: includes the Bottom Right button', any(e.get('AXTitle') == 'Bottom Right' for e in z['elements']))
        rz, z = L.observe(h, w, region={'x': -30, 'y': -30, 'width': 100, 'height': 100})
        R.check('C edge: negative origin clamps to 0,0,70x70', z['region'] == {'x': 0, 'y': 0, 'width': 70, 'height': 70}, z.get('region'))
        # undersized / invalid
        for label, region, needle in [('8x8', {'x': 10, 'y': 10, 'width': 8, 'height': 8}, '16'), ('clamps below 16', {'x': W - 5, 'y': 10, 'width': 100, 'height': 100}, '16'),
                                      ('fully outside', {'x': W + 10, 'y': H + 10, 'width': 100, 'height': 100}, 'inside'), ('missing field', {'x': 1, 'y': 1, 'width': 50}, 'region must be')]:
            r2 = h.call('computer_observe', window_id=w['window_id'], region=region)
            R.check(f'C undersized/invalid ({label}) rejected loudly', r2.get('isError') and needle in json.dumps(r2), json.dumps(L.strip(r2))[:300])
        rz, z = L.observe(h, w, region={'x': 100, 'y': 100, 'width': 16, 'height': 16})
        R.check('C: exactly-minimum 16x16 region works', (L.sips_size(L.image(rz)['data'], 'region-16') == (z['region_image_width'], z['region_image_height'])), z.get('region_image_width'))
        R.check('C: helper still alive after rejected regions', h.alive())
    finally: L.stop(f)

# ---------------------------------------------------------------------------------------------------------------- D
def section_D():
    f, w = lab()
    try:
        r, o = L.observe(h, w)
        field = input_field(o)
        inc = keyed(o, 'Increment')
        # D1: type, Return, press (all by element)
        text = 'batch one ✓'
        t0 = time.time()
        r2 = h.call('computer_action', observation=o['observation'], actions=[{'action': 'type', 'element': field['id'], 'text': text}, {'action': 'key', 'key': 'return', 'element': field['id']}, {'action': 'press', 'element': inc['id']}])
        wall = (time.time() - t0) * 1000
        m = L.meta(r2); note_paths(m)
        R.check('D1: 3-step batch (type, Return, press) succeeds', not r2.get('isError') and m.get('completed') == 3 and m.get('requested') == 3 and len(m['steps']) == 3 and all(s['ok'] for s in m['steps']), json.dumps(L.strip(r2))[:800])
        R.check('D1: exactly one image and one observation in the result', sum(1 for c in r2['content'] if c['type'] == 'image') == 1 and 'elements' in m and 'stopped_at' not in m)
        s = L.settle_state(f)
        R.check('D1: fixture shows submitted text exactly once', s['submits'] == 1 and s['submitted_text'] == text and s['input'] == text and s['input'].count(text) == 1, {k: s[k] for k in ('submits', 'submitted_text', 'input')})
        R.check('D1: press step ran (count==1)', s['count'] == 1)
        R.info(f"   D1 wall {wall:.0f} ms; step paths: {[(x.get('action'), x.get('type_path') or x.get('key_path') or x.get('accessibility_action')) for x in m['steps']]}")
        # D1b: click the field (stamped fallback focuses it), type, Return
        text2 = 'batch two'
        r, o = L.observe(h, w)
        field = input_field(o)
        cx, cy = L.center(field)
        r2 = h.call('computer_action', observation=o['observation'], actions=[{'action': 'click', 'x': cx, 'y': cy}, {'action': 'type', 'element': field['id'], 'text': text2}, {'action': 'key', 'key': 'return', 'element': field['id']}])
        m = L.meta(r2); note_paths(m)
        R.info(f"   D1b click-focus batch: isError={r2.get('isError')} completed={m.get('completed')} steps={[(x.get('action'), x['ok'], x.get('error', '')[:80], x.get('click_path'), x.get('accessibility_action')) for x in m.get('steps', [])]}")
        s = L.settle_state(f)
        # Documented behaviour: a stamped click into a text field of a NON-key window changes no pixels, so it is reported as a loud 'no visible change' failure and the batch stops at step 1.
        R.check('D1b: click-focus step on a text field in a background window stops the batch loudly at step 1, later steps not run', r2.get('isError') and m.get('stopped_at') == 1 and m.get('completed') == 0 and len(m['steps']) == 1 and s['submits'] == 1, json.dumps(L.strip(r2))[:500])
        R.info(f"   D1b fixture after: first_responder={s.get('first_responder')} window_is_key={s.get('window_is_key')} (was the click delivered? unknown by design)")
        # D2: mid-batch failure. Mutate changes Target's title, so step 2 is stale; step 3 must not run.
        r, o = L.observe(h, w)
        mut, tgt, inc = keyed(o, 'Mutate'), keyed(o, 'Target'), keyed(o, 'Increment')
        before = L.settle_state(f)
        r2 = h.call('computer_action', observation=o['observation'], actions=[{'action': 'press', 'element': mut['id']}, {'action': 'press', 'element': tgt['id']}, {'action': 'press', 'element': inc['id']}])
        m = L.meta(r2)
        R.check('D2: isError, stopped_at=2, completed=1, 2 step entries', r2.get('isError') is True and m.get('stopped_at') == 2 and m.get('completed') == 1 and len(m['steps']) == 2 and m['steps'][0]['ok'] and not m['steps'][1]['ok'], json.dumps(L.strip(r2))[:900])
        R.check('D2: original error text preserved (stale_target, step 2, earlier steps executed)', 'stale_target' in m.get('error', '') and 'Step 2' in m['error'] and 'executed' in m['error'], m.get('error'))
        s = L.settle_state(f)
        R.check('D2: fixture proves step 3 NOT executed and step 2 not applied', s['count'] == before['count'] and s['counts'].get('btn.target', 0) == 0 and s['counts'].get('btn.mutate') == 1, counters(s))
        R.check('D2: fresh observation attached (new token, rows, image, shows mutated Target)', m.get('observation') not in (None, o['observation']) and L.image(r2) is not None and keyed(m, 'Target (changed)') is not None)
        # D5 (needs the mutated state, so run before resetting): element + x/y where the element changed -> stale, nothing delivered
        # Mutate already ran. Build a fresh observation, re-mutate is impossible, so use a new fixture below.
        # D3: validation failures dispatch nothing, token survives
        r, o = L.observe(h, w); inc = keyed(o, 'Increment'); base = L.settle_state(f)
        step = {'action': 'press', 'element': inc['id']}
        cases = [('7 steps', dict(actions=[step] * 7), 'at most 6'), ('bad element id', dict(actions=[step, {'action': 'press', 'element': 9999}]), 'element 9999'),
                 ('both forms', dict(action='press', element=inc['id'], actions=[step]), 'not both'), ('coord outside image', dict(actions=[step, {'action': 'click', 'x': o['width'] + 5, 'y': 5}]), 'inside the screenshot'),
                 ('unknown action', dict(actions=[step, {'action': 'teleport'}]), 'unknown action'), ('empty', dict(actions=[]), 'empty'),
                 ('foreground batch (D4)', dict(mode='foreground', actions=[step]), 'background mode only')]
        for label, args, needle in cases:
            r2 = h.call('computer_action', observation=o['observation'], **args)
            R.check(f'D3/D4 {label}: refused ({needle!r})', r2.get('isError') and needle in json.dumps(r2), json.dumps(L.strip(r2))[:300])
        s = L.settle_state(f)
        R.check('D3/D4: fixture state unchanged by all rejected batches', s['counts'] == base['counts'] and s['count'] == base['count'] and s['events'] == base['events'], (counters(s), counters(base)))
        r2 = h.call('computer_action', observation=o['observation'], actions=[step])
        R.check('D3/D4: the SAME observation token still works afterwards', not r2.get('isError') and L.settle_state(f)['count'] == base['count'] + 1, json.dumps(L.strip(r2))[:300])
        R.check('D3: front-of-queue sanity: helper alive', h.alive())
    finally: L.stop(f)
    # D5 on a fresh fixture
    f, w = lab()
    try:
        r, o = L.observe(h, w)
        mut, tgt = keyed(o, 'Mutate'), keyed(o, 'Target'); x, y = L.center(tgt)
        r2 = h.call('computer_action', observation=o['observation'], actions=[{'action': 'press', 'element': mut['id']}, {'action': 'click', 'element': tgt['id'], 'x': x, 'y': y}])
        m = L.meta(r2); s = L.settle_state(f)
        R.check('D5: step with element + x/y whose element changed is refused as stale (not delivered)', r2.get('isError') and m.get('stopped_at') == 2 and 'stale_target' in m.get('error', '') and s['counts'].get('btn.target', 0) == 0, json.dumps(L.strip(r2))[:700])
        # sanity: element + x/y with an unchanged element goes through
        r, o = L.observe(h, w); inc = keyed(o, 'Increment'); x, y = L.center(inc)
        r2 = h.call('computer_action', observation=o['observation'], actions=[{'action': 'click', 'element': inc['id'], 'x': x, 'y': y}])
        R.check('D5 control: element + x/y with an unchanged element works', not r2.get('isError') and L.settle_state(f)['count'] == 1, json.dumps(L.strip(r2))[:300])
    finally: L.stop(f)

# ---------------------------------------------------------------------------------------------------------------- E
def section_E():
    f, w = lab('--web')
    try:
        # field that already has text AND a selection (fixture selects "SELECT" in "abc SELECT xyz" at launch): done first, before any other focus change
        r, o = L.observe(h, w)
        pf = next(e for e in o['elements'] if e.get('value') == 'abc SELECT xyz')
        s0 = L.settle_state(f); R.info(f"   prefilled before: {s0.get('prefilled')!r} selection={s0.get('prefilled_sel')} first_responder={s0.get('first_responder')} window_is_key={s0.get('window_is_key')}")
        R.check('E selection fixture precondition: "SELECT" is selected in the prefilled field', s0.get('prefilled_sel') == [4, 6], s0.get('prefilled_sel'))
        r2, m = act(o, action='type', element=pf['id'], text='REPLACED')
        s = L.settle_state(f)
        R.info(f"   prefilled after: {s.get('prefilled')!r} selection={s.get('prefilled_sel')} type_path={m.get('type_path')} note={m.get('accessibility_insert_note')}")
        R.check('E selection: typed text replaces the selection exactly once ("abc REPLACED xyz")', not r2.get('isError') and s['prefilled'] == 'abc REPLACED xyz', s.get('prefilled'))
        R.check('E selection: reports type_path=accessibility_insert and text_verified', m.get('type_path') == 'accessibility_insert' and m.get('text_verified') is True, (m.get('type_path'), m.get('text_verified')))
        # caret only (no selection) in a field with text: inserts at the caret, keeps the rest
        r, o = L.observe(h, w)
        pf = next(e for e in o['elements'] if e.get('value') == 'abc REPLACED xyz')
        r2, m = act(o, action='type', element=pf['id'], text='++')
        s = L.settle_state(f)
        R.check('E caret: second type inserts once at the caret and keeps existing text', not r2.get('isError') and s['prefilled'].count('++') == 1 and s['prefilled'].replace('++', '') == 'abc REPLACED xyz', s.get('prefilled'))
        # plain empty NSTextField
        r, o = L.observe(h, w)
        field = input_field(o)
        r2, m = act(o, action='type', element=field['id'], text='plain ✓')
        s = L.settle_state(f)
        R.check('E plain NSTextField: ok, type_path=accessibility_insert, text_verified true', not r2.get('isError') and m.get('type_path') == 'accessibility_insert' and m.get('text_verified') is True, json.dumps(L.strip(r2))[:500])
        R.check('E plain NSTextField: text present exactly once in the fixture', s['input'] == 'plain ✓', s['input'])
        # secure field
        r, o = L.observe(h, w)
        secure = secure_field(o)
        r2 = h.call('computer_action', observation=o['observation'], action='type', element=secure['id'], text='leak')
        s = L.settle_state(f)
        R.check('E secure: type refused with a named reason, nothing sent', r2.get('isError') and 'secure text field' in json.dumps(r2) and s['secure_intact'] and s['secure_length'] == 15, json.dumps(L.strip(r2))[:300])
        r, o = L.observe(h, w)
        r2 = h.call('computer_action', observation=o['observation'], action='set_value', element=secure_field(o)['id'], text='leak')
        R.check('E secure: set_value refused too, value intact', r2.get('isError') and L.settle_state(f)['secure_intact'], json.dumps(L.strip(r2))[:300])
        R.check('E secure: the secure value never appeared in any helper output so far', h.secret_hits == 0, h.secret_hits)
        # search field (element type): which path?
        r, o = L.observe(h, w)
        sf = next(e for e in o['elements'] if e.get('value') == 'find me')
        r2, m = act(o, action='type', element=sf['id'], text=' +more')
        s = L.settle_state(f)
        R.info(f"   search field type: type_path={m.get('type_path')} text_verified={m.get('text_verified')} search={s.get('search')!r} note={m.get('accessibility_insert_note')}")
        R.check('E search field: text landed exactly once', not r2.get('isError') and s['search'].count('+more') == 1, s.get('search'))
        # key-event fallback: no element -> keys go to the window's current focus. Provoked deliberately.
        r, o = L.observe(h, w); s0 = L.settle_state(f)
        r2, m = act(o, action='type', text='KEYEV')
        s = L.settle_state(f)
        R.info(f"   no-element type: isError={r2.get('isError')} type_path={m.get('type_path')} text_verified={m.get('text_verified')} first_responder={s.get('first_responder')} prefilled={s.get('prefilled')!r} input={s.get('input')!r} search={s.get('search')!r} err={m.get('error')}")
        landed = [k for k in ('prefilled', 'input', 'search') if s.get(k, '').count('KEYEV')]
        R.check('E key-event fallback (no element): reports type_path=key_events and the text landed exactly once somewhere', not r2.get('isError') and m.get('type_path') == 'key_events' and sum(s.get(k, '').count('KEYEV') for k in ('prefilled', 'input', 'search')) == 1, (m.get('type_path'), landed, json.dumps(L.strip(r2))[:300]))
        # button element -> not a text role: falls back to key events with a note
        # web view
        time.sleep(1.0)
        r, o = L.observe(h, w)
        webrows = [e for e in o['elements'] if e.get('AXRole') in ('AXTextField', 'AXTextArea', 'AXWebArea', 'AXStaticText') and 'web' in json.dumps(e).lower()]
        R.info(f"   web view AX exposure: {len(webrows)} candidate rows: {json.dumps(webrows)[:400]}")
        wi = next((e for e in o['elements'] if 'web input' in json.dumps(e)), None)
        if wi:
            r2, m = act(o, action='type', element=wi['id'], text='webtext')
            s = L.settle_state(f)
            R.info(f"   web <input>: type_path={m.get('type_path')} text_verified={m.get('text_verified')} fixture web={s['web']} note={m.get('accessibility_insert_note')} err={m.get('error')}")
            R.check('E web <input>: text present exactly once', s['web'].get('input', '').count('webtext') == 1, s['web'])
            r, o = L.observe(h, w)
            we = next((e for e in o['elements'] if 'web editable' in json.dumps(e)), None)
            if we:
                r2, m = act(o, action='type', element=we['id'], text='editable')
                s = L.settle_state(f)
                R.info(f"   web contenteditable: type_path={m.get('type_path')} text_verified={m.get('text_verified')} fixture web={s['web']} err={m.get('error')}")
                R.check('E web contenteditable: text present exactly once', s['web'].get('editable', '').count('editable') == 1, s['web'])
            else: R.info('   web contenteditable not exposed through AX in this fixture window (not forced)')
        else:
            R.info('   web <input>/contenteditable are NOT exposed through accessibility for this background WKWebView window; no web typing test forced')
        R.check('E: secure value never appeared in any output (whole section)', h.secret_hits == 0, h.secret_hits)
    finally: L.stop(f)

# ---------------------------------------------------------------------------------------------------------------- F
def section_F():
    f, w = lab()
    try:
        r, o = L.observe(h, w)
        field = input_field(o)
        r2, m = act(o, action='type', element=field['id'], text='ret me'); L.settle_state(f)
        r, o = L.observe(h, w)
        r2, m = act(o, action='key', key='return', element=field['id'])
        s = L.settle_state(f)
        R.check('F Return on the text field: submit action exactly once, key_path reported', not r2.get('isError') and s['submits'] == 1 and s['submitted_text'] == 'ret me' and m.get('key_path') in ('accessibility_confirm', 'key_events'), (s['submits'], s['submitted_text'], m.get('key_path'), m.get('error')))
        R.info(f"   Return (element): key_path={m.get('key_path')} note={m.get('accessibility_note')}")
        # Return again without element: uses the app's focused element if any
        r, o = L.observe(h, w)
        r2, m = act(o, action='key', key='return')
        s = L.settle_state(f)
        R.info(f"   Return (no element): isError={r2.get('isError')} key_path={m.get('key_path')} submits={s['submits']} err={m.get('error')}")
        # Escape on the search field
        r, o = L.observe(h, w)
        sf = next(e for e in o['elements'] if e.get('value') == 'find me')
        r2, m = act(o, action='key', key='escape', element=sf['id'])
        s = L.settle_state(f)
        R.info(f"   Escape on NSSearchField: isError={r2.get('isError')} key_path={m.get('key_path')} search={s.get('search')!r} note={m.get('accessibility_note')} err={m.get('error')}")
        R.check('F Escape on the search field: reports a key_path', not r2.get('isError') and m.get('key_path') in ('accessibility_cancel', 'key_events'), json.dumps(L.strip(r2))[:300])
        R.check('F Escape on the search field cancels (clears) it', s.get('search') == '', s.get('search'))
        # Sheet: open by pressing, then Escape (no element: AXCancel on focused element or window, else key events)
        r, o = L.observe(h, w)
        osb = keyed(o, 'Open Sheet'); r2, m = act(o, action='press', element=osb['id']); time.sleep(0.5)
        R.check('F sheet opened by press', L.settle_state(f, 'sheet', 'open')['sheet'] == 'open', L.state(f)['sheet'])
        r, o = L.observe(h, w)
        R.info(f"   sheet rows: {[ (e.get('AXRole'), e.get('AXTitle')) for e in o['elements'] if e.get('AXRole') in ('AXSheet','AXButton') and e.get('AXTitle') in ('Cancel','OK',None)][:8]}")
        r2, m = act(o, action='key', key='escape')
        s = L.settle_state(f, 'sheet', 'cancelled', 1.5)
        R.info(f"   Escape on sheet: isError={r2.get('isError')} key_path={m.get('key_path')} sheet={s['sheet']} note={m.get('accessibility_note')} err={m.get('error')}")
        R.check('F Escape cancels the sheet and reports key_path', not r2.get('isError') and s['sheet'] == 'cancelled' and m.get('key_path') in ('accessibility_cancel', 'key_events'), (s['sheet'], m.get('key_path'), m.get('error')))
    finally: L.stop(f)

# ---------------------------------------------------------------------------------------------------------------- G
def settle_run(label, flags, n=10):
    f, w = lab(*flags)
    ms, settled, walls = [], [], []
    try:
        r, o = L.observe(h, w)
        for i in range(n):
            inc = keyed(o, 'Increment')
            t = time.time(); r2 = h.call('computer_action', observation=o['observation'], action='press', element=inc['id']); walls.append((time.time() - t) * 1000)
            m = L.meta(r2)
            if r2.get('isError'): R.check(f'G {label}: action {i} ok', False, json.dumps(L.strip(r2))[:300]); break
            ms.append(m['settle_ms']); settled.append(m['settled']); o = m
        R.check(f'G {label}: all {len(ms)} actions ok and fixture count matches', len(ms) == n and L.settle_state(f)['count'] == n)
    finally: L.stop(f)
    return ms, settled, walls
def section_G():
    ms, settled, walls = settle_run('static', [])
    R.info(f'   static: settle_ms min/median/max = {min(ms)}/{statistics.median(ms)}/{max(ms)}; settled {sum(settled)}/{len(settled)}; wall ms min/median/max = {min(walls):.0f}/{statistics.median(walls):.0f}/{max(walls):.0f}')
    R.check('G static fixture: settled true every time, settle_ms within 80..400', all(settled) and min(ms) >= 80 and max(ms) <= 400, (ms, settled))
    for label, flags in (('--spinner (indeterminate NSProgressIndicator)', ['--spinner']), ('--animate (repainting view)', ['--animate'])):
        ms2, settled2, walls2 = settle_run(label, flags, n=4)
        R.info(f'   {label}: settle_ms {ms2}; settled {settled2}; wall ms {[round(x) for x in walls2]}')
        R.check(f'G {label}: action ok, cap reached ~800 ms with settled=false' if 'animate' in label else f'G {label}: actions ok (see numbers)', len(ms2) == 4 and ((all(not s for s in settled2) and all(800 <= m <= 1200 for m in ms2)) if 'animate' in label else True), (ms2, settled2))

# ---------------------------------------------------------------------------------------------------------------- H
def reading_order(rows, tol=8):
    framed = sorted(rows, key=lambda e: (e['bounds']['y'], e['id'])); out, row, anchor = [], [], 0
    for e in framed:
        if row and e['bounds']['y'] - anchor > tol: out += sorted(row, key=lambda e: (e['bounds']['x'], e['id'])); row = []
        if not row: anchor = e['bounds']['y']
        row.append(e)
    return out + sorted(row, key=lambda e: (e['bounds']['x'], e['id']))
def section_H():
    f, w = lab('--many')
    try:
        rfull, full = L.observe(h, w, interactive_only=False, max_nodes=500)
        R.info(f"   many: {len(full['elements'])} rows in the full observation, window {full['width']}x{full['height']}")
        R.check('H: > 100 controls present', sum(1 for e in full['elements'] if e.get('AXRole') == 'AXButton' and (e.get('AXTitle') or '')[:1] in 'MD' and (e.get('AXTitle') or '')[1:].isdigit()) >= 96)
        # default filter (interactive_only) with max_nodes 10
        r, o = L.observe(h, w, interactive_only=True, max_nodes=10)
        rows = o['elements']
        titles = [e.get('AXTitle') for e in rows]
        R.info(f'   returned titles (reading order check): {titles}')
        R.check('H: more_matches_not_returned set', o['more_matches_not_returned'] is True and len(rows) == 10, (o['more_matches_not_returned'], len(rows)))
        R.check('H: no disabled control (D###) returned although they are interactive', not any((t or '').startswith('D') and (t or '')[1:].isdigit() for t in titles), titles)
        R.check('H: every returned row is actionable (AXPress or value_settable)', all('AXPress' in e.get('actions', []) or e.get('value_settable') for e in rows), rows)
        # expected = enabled actionable matched rows in reading order, first 10. Disabled: D### buttons and the title-bar minimise/zoom (no title, in the title bar).
        def disabled(e):
            t = e.get('AXTitle') or ''
            return (t.startswith('D') and t[1:].isdigit())
        pool = [e for e in full['elements'] if ('AXPress' in e.get('actions', []) or e.get('value_settable')) and 'bounds' in e and not disabled(e) and e['AXRole'] in ('AXButton', 'AXTextField', 'AXCheckBox')]
        order = [e['id'] for e in reading_order(pool)]
        got = [e['id'] for e in rows]
        R.info(f'   expected first 10 ids {order[:12]} | got {got}')
        # window zoom/minimise buttons are disabled in this fixture and are not distinguishable from the rows: drop them from `order` when the helper (correctly) skipped them
        R.check('H: returned rows are in reading order (top to bottom, then left to right)', got == [e['id'] for e in reading_order(rows)], got)
        R.check('H: returned rows are a prefix of the enabled-actionable reading order (ignoring disabled window buttons)', [i for i in got] == [i for i in order if i in set(got)] and set(got) <= set(order[:14]), (got, order[:14]))
        # pressing a returned id hits that exact control
        for pick in [e for e in rows if (e.get('AXTitle') or '').startswith('M')][:2]:
            s0 = L.settle_state(f)
            r2, m = act(o, action='press', element=pick['id'])
            s = L.settle_state(f)
            R.check(f'H: pressing returned id {pick["id"]} ({pick["AXTitle"]}) hits exactly that control', not r2.get('isError') and s['many_last'] == pick['AXTitle'] and sum(s['counts'].get(k, 0) for k in s['counts'] if k.startswith('many.')) == sum(s0['counts'].get(k, 0) for k in s0['counts'] if k.startswith('many.')) + 1 and s['counts'].get('many.' + pick['AXTitle'][1:]) == 1, (s['many_last'], pick['AXTitle'], s['counts'], m.get('error')))
            r, o = L.observe(h, w, interactive_only=True, max_nodes=10)
        # no truncation: tree order, no flag
        r, o3 = L.observe(h, w, interactive_only=True, max_nodes=500)
        R.check('H: everything fits -> more_matches_not_returned false', o3['more_matches_not_returned'] is False, o3['nodes_returned'])
    finally: L.stop(f)

# ---------------------------------------------------------------------------------------------------------------- I
def error_and_alive(r):
    m = L.meta(r)
    return r.get('isError') is True and isinstance(m.get('error'), str), m
def alive_and_answers():
    try: return h.alive() and isinstance(L.ok_meta(h.call('computer_windows')), list)
    except Exception as e: return False
def section_I():
    f, w = lab()
    try:
        r, o = L.observe(h, w); inc = keyed(o, 'Increment')
        # stale (never issued) token
        r2 = h.call('computer_action', observation='not-a-token', action='press', element=inc['id']); ok, m = error_and_alive(r2)
        R.check('I stale token: isError, original text first, fresh observation attached, nothing pressed', ok and 'Missing, expired or consumed' in m['error'] and m.get('observation') and m.get('elements') and L.image(r2) and L.settle_state(f)['count'] == 0, json.dumps(L.strip(r2))[:400])
        R.check('I stale token: helper alive and answering', alive_and_answers())
        # consumed token reuse: use the fresh token once, replay it
        o = m
        inc = keyed(o, 'Increment'); r2 = h.call('computer_action', observation=o['observation'], action='press', element=inc['id']); assert not r2.get('isError')
        r3 = h.call('computer_action', observation=o['observation'], action='press', element=inc['id']); ok, m3 = error_and_alive(r3)
        R.check('I consumed token reuse: isError + fresh observation, press NOT repeated', ok and 'consumed' in m3['error'] and m3.get('elements') and L.settle_state(f)['count'] == 1, json.dumps(L.strip(r3))[:400])
        R.check('I consumed token: helper alive and answering', alive_and_answers())
        # moved/resized
        r, o = L.observe(h, w); inc = keyed(o, 'Increment')
        os.kill(f.pid, signal.SIGUSR2); time.sleep(0.6)
        r2 = h.call('computer_action', observation=o['observation'], action='press', element=inc['id']); ok, m = error_and_alive(r2)
        R.check('I moved/resized window: isError, "moved, resized or closed", fresh observation of the moved window, no press', ok and 'moved, resized or closed' in m['error'] and m.get('elements') and L.settle_state(f)['count'] == 1, json.dumps(L.strip(r2))[:500])
        R.check('I moved/resized: helper alive and answering', alive_and_answers())
    finally: L.stop(f)
    # closed window (process alive)
    f, w = lab()
    try:
        r, o = L.observe(h, w); inc = keyed(o, 'Increment')
        os.kill(f.pid, signal.SIGUSR1); time.sleep(0.8)
        r2 = h.call('computer_action', observation=o['observation'], action='press', element=inc['id']); ok, m = error_and_alive(r2)
        R.check('I closed window: isError, original error first, observation_error instead of a fresh observation', ok and 'moved, resized or closed' in m['error'] and 'observation_error' in m and 'elements' not in m, json.dumps(L.strip(r2))[:500])
        R.info(f"   closed window: error={m.get('error')!r} observation_error={m.get('observation_error')!r}")
        R.check('I closed window: helper alive and answering', alive_and_answers())
    finally: L.stop(f)
    # killed process
    f, w = lab()
    try:
        r, o = L.observe(h, w); inc = keyed(o, 'Increment')
        f.kill(); f.wait(timeout=3); time.sleep(0.8)
        r2 = h.call('computer_action', observation=o['observation'], action='press', element=inc['id']); ok, m = error_and_alive(r2)
        R.check('I killed process: isError with original error + observation_error', ok and 'observation_error' in m, json.dumps(L.strip(r2))[:500])
        R.info(f"   killed process: error={m.get('error')!r} observation_error={m.get('observation_error')!r}")
        R.check('I killed process: helper alive and answering', alive_and_answers())
    finally: L.stop(f)

try:
    for sec in WANT:
        print(f'===== {sec}', flush=True)
        try: globals()['section_' + sec]()
        except SystemExit: raise
        except Exception as e:
            # Lead with the exception's own message (the helper's error text): the tail of a traceback cuts it off.
            where = ' < '.join(f'{t.filename.rsplit("/", 1)[-1]}:{t.lineno} {t.name}' for t in reversed(traceback.extract_tb(e.__traceback__)[-4:]))
            R.check(f'section {sec} ran to completion', False, f'{type(e).__name__}: {str(e)[:400]} @ {where}')
    print('OBSERVED paths:', {k: sorted(v) for k, v in OBSERVED.items()})
finally:
    h.close()
    L.kill_all()
sys.exit(R.summary())
