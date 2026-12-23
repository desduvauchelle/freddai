import sys,json,os
# Codex app-server stand-in: three approval requests raised at once (the host queues the 2nd and 3rd behind the 1st).
# Every decision the host sends back is appended to $FIXTURE_LOG as {"id":..,"decision":..}.
log = sys.argv[1] if len(sys.argv) > 1 else os.environ['FIXTURE_LOG']
def out(v): print(json.dumps(v),flush=True)
done=0
for line in sys.stdin:
 v=json.loads(line)
 if v.get('method')=='initialize':out({'id':1,'result':{}})
 elif v.get('method') in ['thread/start','thread/resume']:out({'id':2,'result':{'thread':{'id':'provider-session'}}})
 elif v.get('method')=='turn/start':
  out({'id':3,'result':{'turn':{'id':'turn'}}})
  for i,c in ((91,'echo one'),(92,'echo two'),(93,'echo three')):
   out({'id':i,'method':'item/commandExecution/requestApproval','params':{'command':c}})
 elif v.get('id') in (91,92,93) and 'result' in v:
  r=v['result']
  with open(log,'a') as f: f.write(json.dumps({'id':v['id'],'decision':r.get('decision',r.get('action'))})+'\n')
  done+=1
  if done==3:
   out({'method':'item/completed','params':{'item':{'id':'message','type':'agentMessage','text':'done'}}})
   out({'method':'turn/completed','params':{'turn':{'status':'completed'}}})
