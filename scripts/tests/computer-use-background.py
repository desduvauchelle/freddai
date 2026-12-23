"""A native fixture must be running and NOT frontmost (launch it with --no-activate; add --large so the screenshot
exceeds 1280 px and the downscaled coordinate space is exercised: /tmp/freddai-fixture --no-activate --large).
Keyboard/scroll/click-fallback coverage is in computer-use-background-input.py.
Verifies actual target state plus unchanged foreground app and mouse location.
"""
import json, subprocess, sys, time, base64
p = subprocess.Popen([sys.argv[1]],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
seq=0
def call(name, **args):
 global seq
 seq+=1
 p.stdin.write(json.dumps(dict(jsonrpc='2.0',id=seq,method='tools/call',params=dict(name=name,arguments=args)))+'\n');p.stdin.flush()
 return json.loads(p.stdout.readline())['result']
def data(r):
 assert not r.get('isError'),r
 return json.loads(r['content'][0]['text'])
def jpeg_size(b64):
 """(width, height) from the JPEG's SOF marker, so the test needs no imaging library."""
 b=base64.b64decode(b64); assert b[:2]==b'\xff\xd8','not a JPEG'
 i=2
 while i<len(b):
  assert b[i]==0xFF; m=b[i+1]; n=int.from_bytes(b[i+2:i+4],'big')
  if m in (0xC0,0xC1,0xC2): return int.from_bytes(b[i+7:i+9],'big'),int.from_bytes(b[i+5:i+7],'big')
  i+=2+n
 raise AssertionError('no SOF marker')
def desktop():
 return json.loads(subprocess.check_output(['/tmp/freddai-focus-state'],text=True))
try:
 before=desktop()
 w=next(w for w in data(call('computer_windows')) if w['title']=='Freddai Computer Test Fixture')
 assert before['pid']!=w['pid'], 'Target must be in background'
 r0=call('computer_observe',window_id=w['window_id'],interactive_only=False,max_nodes=500);o=data(r0)
 img=r0['content'][1]
 assert img['mimeType']=='image/jpeg',img['mimeType']
 iw,ih=jpeg_size(img['data']);assert max(iw,ih)<=1280,(iw,ih)
 assert (iw,ih)==(o['width'],o['height']),('reported size must equal the image size',iw,ih,o['width'],o['height'])
 assert o['image_format']=='jpeg' and 0<o['image_scale']<=1,o
 print(f"Observation image is JPEG {iw}x{ih} (image_scale {o['image_scale']}); long edge <= 1280.")
 old=int(next(e['value'].split(': ')[1] for e in o['elements'] if e.get('value','').startswith('Count: ')))
 button=next(e for e in o['elements'] if e.get('AXTitle')=='Increment')
 b=button['bounds'];x=round(b['x']+b['width']/2);y=round(b['y']+b['height']/2)
 r=call('computer_action',observation=o['observation'],action='click',x=x,y=y);o=data(r)
 assert any(e.get('value')==f'Count: {old+1}' for e in o['elements']),o
 assert isinstance(o['settle_ms'],int) and isinstance(o['settled'],bool) and o['settle_ms']<=1500,o
 print('Click at the centre of the Increment row bounds (returned-image pixels) hit the control; settle_ms=%s settled=%s.'%(o['settle_ms'],o['settled']))
 # A failing action (consumed token replayed) is an error that still carries a fresh observation to replan from.
 failed=call('computer_action',observation='not-a-token',action='click',x=x,y=y)
 assert failed.get('isError'),failed
 fm=json.loads(failed['content'][0]['text'])
 assert 'observation' in fm['error'].lower() and fm.get('observation') and fm['observation']!=o['observation'] and fm['elements'],fm
 assert failed['content'][1]['mimeType']=='image/jpeg'
 assert 'observation_error' not in fm
 print('Failed action returned isError together with a fresh observation token.')
 o=fm
 after=desktop();assert after['pid']==before['pid'],(before,after)
 print('Background coordinate click changed counter without changing foreground app.')
 field=next(e for e in o['elements'] if e.get('AXRole')=='AXTextField')
 o=data(call('computer_action',observation=o['observation'],action='set_value',element=field['id'],text='Background edit ✓'))
 assert any(e.get('value')=='Background edit ✓' for e in o['elements']),o
 after=desktop();assert after['pid']==before['pid'],(before,after)
 if '--allow-human-motion' in sys.argv and after['mouse']!=before['mouse']:
  print('Background field editing verified; foreground app unchanged. Pointer assertion skipped during human movement.')
 else:
  assert after['mouse']==before['mouse'], 'Mouse changed during test (human movement also triggers this check)'
  print('Background field editing verified; foreground app and real pointer remained unchanged.')
 o=data(call('computer_observe',window_id=w['window_id'],interactive_only=False,max_nodes=500))
 r=call('computer_action',observation=o['observation'],action='hover',x=x,y=y);data(r)
 overlays=desktop()['overlays']; assert overlays, 'Agent cursor window is not visible'
 subprocess.run(['/usr/sbin/screencapture','-x','-l',str(overlays[0]),'/tmp/freddai-background-cursor.png'],check=True)
 assert desktop()['pid']==before['pid']
 print('Captured visible cursor; hover did not activate target.')
finally:
 p.stdin.close();p.wait(timeout=5)
