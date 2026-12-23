"""Background type/key/scroll/click-fallback checks against the native fixture. Never uses mode=foreground.
Launches the fixture with --no-activate so the person's frontmost app is untouched. Around EVERY action it asserts the
frontmost PID and the real pointer are unchanged, and samples /tmp/freddai-focus-state mid-action to catch a transient
frontmost change. Observes only the fixture's own windows.
Usage: computer-use-background-input.py <helper> [--allow-human-motion] [--allow-activate]
  --allow-activate: also launch an ACTIVE fixture (it becomes frontmost, taking focus from the person) and assert
  type/key/scroll/click-fallback are refused; the previous app is re-activated afterwards. Default off: prints SKIP.
Requires /tmp/freddai-focus-state and /tmp/freddai-fixture (see scripts/tests/computer-use-*.swift)."""
import json, subprocess, sys, threading, time, atexit
helper=sys.argv[1]
human='--allow-human-motion' in sys.argv
TITLE='Freddai Computer Test Fixture'
fixture=subprocess.Popen(['/tmp/freddai-fixture','--no-activate','--scroll','--clickview'])
active_fixture=None
p=subprocess.Popen([helper],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
seq=0
def call(name, **args):
 global seq
 seq+=1
 p.stdin.write(json.dumps(dict(jsonrpc='2.0',id=seq,method='tools/call',params=dict(name=name,arguments=args)))+'\n');p.stdin.flush()
 return json.loads(p.stdout.readline())['result']
def data(r):
 assert not r.get('isError'),r
 return json.loads(r['content'][0]['text'])
_focus=None; _focus_lock=threading.Lock()
def desktop():
 # One long-lived sampler: spawning it per sample exhausts the system tccd's file descriptors and the helper then reports Screen Recording as missing.
 global _focus
 with _focus_lock:
  if _focus is None or _focus.poll() is not None:
   _focus=subprocess.Popen(['/tmp/freddai-focus-state','--serve'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True); atexit.register(_focus.kill)
  _focus.stdin.write('\n'); _focus.stdin.flush(); line=_focus.stdout.readline()
  if not line: raise RuntimeError('freddai-focus-state --serve closed stdout (rebuild it from scripts/tests/computer-use-focus-state.swift)')
  return json.loads(line)
def err(r): return r['content'][0]['text'] if r.get('isError') else None
results=[]
def check(name,ok,detail=''):
 results.append((name,ok));print(('PASS ' if ok else 'FAIL ')+name+(' -- '+str(detail) if detail and not ok else ''))
def act(label, expect_front=None, **args):
 """Run one computer_action with frontmost/pointer checks before, after and mid-action."""
 b=desktop(); seen=set(); stop=threading.Event()
 def sample():
  while not stop.is_set():
   try: seen.add(desktop()['pid'])
   except Exception: pass
   time.sleep(0.05)
 t=threading.Thread(target=sample);t.start()
 try: r=call('computer_action',**args)
 finally: stop.set();t.join()
 a=desktop(); front=expect_front if expect_front is not None else b['pid']
 check(label+': frontmost unchanged before/after',b['pid']==front and a['pid']==front,(b['pid'],a['pid'],front))
 check(label+': frontmost never changed mid-action',seen<={front},seen)
 check(label+': pointer unchanged',human or a['mouse']==b['mouse'],(b['mouse'],a['mouse']))
 return r
def center(e):
 b=e['bounds'];return round(b['x']+b['width']/2),round(b['y']+b['height']/2)
def values(o): return [e.get('value') for e in o['elements'] if e.get('value')]
def offset(o):
 return next(int(e['value'].split(': ')[1]) for e in o['elements'] if e.get('value','').startswith('Offset: '))
def find_window(pid=None):
 return next(w for w in data(call('computer_windows')) if w['title']==TITLE and (pid is None or w['pid']==pid))
def clickview(o): return next(e for e in o['elements'] if e.get('AXDescription')=='ClickView')
try:
 time.sleep(1.5)
 before=desktop()
 w=find_window(fixture.pid)
 assert before['pid']!=w['pid'],'fixture must not be frontmost'
 def obs(win=w): return data(call('computer_observe',window_id=win['window_id'],interactive_only=False,max_nodes=500))
 # type
 o=obs(); field=next(e for e in o['elements'] if e.get('AXRole')=='AXTextField')
 r=act('type',observation=o['observation'],action='type',element=field['id'],text='bg typed ✓'); o2=data(r)
 check('type: text_verified true',o2.get('text_verified') is True,o2.get('text_verified'))
 check('type: field value changed','bg typed ✓' in values(o2))
 check('type: reports type_path (accessibility_insert or key_events)',o2.get('type_path') in ('accessibility_insert','key_events'),o2.get('type_path'))
 field2=next(e for e in o2['elements'] if e.get('AXRole')=='AXTextField')
 check('type: plain NSTextField value contains the text exactly once (no duplication)',field2.get('value','').count('bg typed ✓')==1,field2.get('value'))
 print('INFO type_path =',o2.get('type_path'),'| accessibility_insert_note =',o2.get('accessibility_insert_note'))
 # key return -> fixture label "Submitted: ..."
 o=obs(); o2=data(act('key return',observation=o['observation'],action='key',key='return'))
 check('key return: action observed',any(v.startswith('Submitted: bg typed') for v in values(o2)),values(o2)[:4])
 check('key return: reports key_path',o2.get('key_path') in ('accessibility_confirm','key_events'),o2.get('key_path'))
 print('INFO key_path =',o2.get('key_path'),'| accessibility_note =',o2.get('accessibility_note'))
 # scroll direction: negative delta = toward the end of the content (offset grows); positive = back toward the top
 o=obs(); area=next(e for e in o['elements'] if e.get('AXRole')=='AXScrollArea'); x,y=center(area); off0=offset(o)
 o2=data(act('scroll -300',observation=o['observation'],action='scroll',x=x,y=y,delta=-300)); off1=offset(o2)
 check('scroll: pixels_changed',o2.get('pixels_changed') is True,o2.get('pixels_changed'))
 check('scroll: negative delta moves toward the end (offset increases)',off1>off0,(off0,off1))
 o=obs(); o2=data(act('scroll +150',observation=o['observation'],action='scroll',x=x,y=y,delta=150)); off2=offset(o2)
 check('scroll: positive delta moves toward the top (offset decreases)',off2<off1,(off1,off2))
 # click fallback on the red/green view: coordinates from its AX frame (image pixels, includes the title bar)
 o=obs(); cv=clickview(o); cx,cy=center(cv)
 r=act('click fallback',observation=o['observation'],action='click',x=cx,y=cy)
 if r.get('isError'): check('click fallback: process-targeted click changed pixels (fixture)',False,err(r))
 else: check('click fallback: process-targeted click changed pixels (fixture)',data(r).get('pixels_changed') is True)
 # stale guard: animation elsewhere in the window must not block a coordinate click (local_region), and animation
 # inside the target's neighbourhood must refuse it
 for flag,label in (('--animate','animated region elsewhere'),('--animate-near','animated region near target')):
  fx=subprocess.Popen(['/tmp/freddai-fixture','--no-activate','--clickview',flag]); time.sleep(1.5)
  try:
   fw=find_window(fx.pid); o=obs(fw); cx,cy=center(clickview(o))
   r=act('stale guard ('+label+')',observation=o['observation'],action='click',x=cx,y=cy)
   if flag=='--animate':
    check('stale guard: click succeeds with animation elsewhere',not r.get('isError'),err(r))
    check('stale guard: reports local_region and window_changed_elsewhere',not r.get('isError') and data(r).get('stale_guard')=='local_region' and data(r).get('window_changed_elsewhere') is True,None if r.get('isError') else data(r).get('stale_guard'))
   else:
    check('stale guard: click refused when the target area changed',bool(r.get('isError')) and 'area around the target changed' in err(r),err(r))
  finally: fx.terminate()
 # blank area derived from the click view frame (left of it, same row): no control there, must fail loudly
 o=obs(); b=clickview(o)['bounds']
 bx,by=round(b['x']-2*b['width']),round(b['y']+b['height']/2)
 r=act('click fallback blank',observation=o['observation'],action='click',x=bx,y=by)
 check('click fallback: blank area fails loudly and says delivery is unknown',bool(r.get('isError')) and 'no visible change' in err(r) and 'MAY STILL HAVE BEEN DELIVERED' in err(r),err(r))
 # refusals while the fixture is frontmost
 if '--allow-activate' in sys.argv:
  prev=before['pid']
  active_fixture=subprocess.Popen(['/tmp/freddai-fixture','--scroll','--clickview'])
  time.sleep(2)
  aw=find_window(active_fixture.pid); front=desktop()['pid']
  check('frontmost setup: active fixture is frontmost',front==aw['pid'],(front,aw['pid']))
  if front==aw['pid']:
   def refused(label,**args):
    o=obs(aw); r=act(label+' (frontmost)',expect_front=aw['pid'],observation=o['observation'],**args)
    check(label+': refused while target is frontmost',bool(r.get('isError')) and 'currently in use' in err(r),err(r))
   o=obs(aw); fld=next(e for e in o['elements'] if e.get('AXRole')=='AXTextField')
   refused('type',action='type',element=fld['id'],text='x')
   refused('key',action='key',key='return')
   o=obs(aw); ar=next(e for e in o['elements'] if e.get('AXRole')=='AXScrollArea'); sx,sy=center(ar)
   refused('scroll',action='scroll',x=sx,y=sy,delta=-100)
   o=obs(aw); cx,cy=center(clickview(o))
   refused('click fallback',action='click',x=cx,y=cy)
 else:
  print('SKIP frontmost refusal assertions (type/key/scroll/click fallback): pass --allow-activate when the Mac is not in use')
finally:
 p.stdin.close();p.wait(timeout=5);fixture.terminate()
 if active_fixture:
  active_fixture.terminate()
  try: subprocess.run(['osascript','-e',f'tell application "System Events" to set frontmost of (first process whose unix id is {before["pid"]}) to true'],timeout=5)
  except Exception as e: print('could not restore previous frontmost app:',e)
print(f'{sum(ok for _,ok in results)}/{len(results)} passed')
sys.exit(0 if all(ok for _,ok in results) else 1)
