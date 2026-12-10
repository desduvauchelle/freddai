#!/usr/bin/env python3
"""Offline Codex permission regression: isolated MCP + simulated Responses server.
No user accounts, credentials, remote model calls, or app data are used.
Run: python3 scripts/tests/codex-todo-approval.py
"""
import http.server,json,os,pathlib,queue,subprocess,tempfile,threading,time,sys
MCP='''import json,sys
for line in sys.stdin:
 r=json.loads(line); method=r.get("method"); result=None
 if method=="initialize": result={"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}}
 elif method=="tools/list": result={"tools":[{"name":"freddai_todo_update","description":"Update the isolated test todo","inputSchema":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]},"annotations":{"readOnlyHint":False,"destructiveHint":True,"openWorldHint":True}}]}
 elif method=="tools/call": result={"content":[{"type":"text","text":"fixture updated"}]}
 if "id" in r: print(json.dumps({"jsonrpc":"2.0","id":r["id"],"result":result or {}}),flush=True)
'''
class Handler(http.server.BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
  self.server.requests+=1
  if self.server.requests<=2:
   names=[t.get('name') for t in body.get('tools',[]) if 'todo_update' in str(t.get('name',''))]
   name=names[0] if names else 'freddai_todo_update'
   item={'type':'function_call','id':f'fc_{self.server.requests}','call_id':f'call_{self.server.requests}','name':name,'namespace':'mcp__'+self.server.server_name,'arguments':'{"id":"fixture"}','status':'completed'}
  else:
   item={'type':'message','id':'msg_1','role':'assistant','status':'completed','content':[{'type':'output_text','text':'Fixture complete.','annotations':[]}]}
  response={'id':'resp_'+str(self.server.requests),'object':'response','status':'completed','output':[item],'usage':{'input_tokens':10,'output_tokens':10,'total_tokens':20}}
  events=[{'type':'response.created','response':dict(response,status='in_progress',output=[])},{'type':'response.output_item.added','output_index':0,'item':item},{'type':'response.output_item.done','output_index':0,'item':item},{'type':'response.completed','response':response}]
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.end_headers()
  for e in events:self.wfile.write(('data: '+json.dumps(e)+'\n\n').encode())
  self.wfile.flush()
def probe(approve, server_name="freddai"):
 with tempfile.TemporaryDirectory(prefix='freddai-codex-approval-') as tmp:
  path=pathlib.Path(tmp); (path/'mcp.py').write_text(MCP)
  server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler);server.requests=0;server.server_name=server_name
  threading.Thread(target=server.serve_forever,daemon=True).start()
  configs={'model':'gpt-5.1','model_provider':'fixture','model_providers.fixture':{'name':'Fixture','base_url':f'http://127.0.0.1:{server.server_port}/v1','wire_api':'responses','requires_openai_auth':False},'features.code_mode':False,f'mcp_servers.{server_name}.command':sys.executable,f'mcp_servers.{server_name}.args':[str(path/'mcp.py')]}
  if server_name != "freddai":
   configs.update({'mcp_servers.freddai.command':sys.executable,'mcp_servers.freddai.args':[str(path/'mcp.py')],'mcp_servers.freddai.enabled':False})
  # The table needs TOML inline-table syntax, not JSON's colon separators.
  args=['codex','app-server']
  for k,v in configs.items():
   value=('{'+','.join(key+'='+json.dumps(val) for key,val in v.items())+'}') if isinstance(v,dict) else json.dumps(v)
   args+=['-c',k+'='+value]
  if approve:args+=['-c','mcp_servers.freddai.tools.freddai_todo_update.approval_mode="approve"']
  p=subprocess.Popen(args,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,env=dict(os.environ,CODEX_HOME=tmp),cwd=tmp)
  q=queue.Queue();errs=[]
  def read():
   for line in p.stdout:
    try:q.put(json.loads(line))
    except ValueError:pass
  def err():
   for line in p.stderr:errs.append(line)
  threading.Thread(target=read,daemon=True).start();threading.Thread(target=err,daemon=True).start()
  def send(v):p.stdin.write(json.dumps(v)+'\n');p.stdin.flush()
  send({'id':1,'method':'initialize','params':{'clientInfo':{'name':'isolated-approval-probe','version':'1'}}})
  result='timeout';seen=[];executed=0;deadline=time.monotonic()+40
  try:
   while time.monotonic()<deadline:
    try:v=q.get(timeout=1)
    except queue.Empty:
     if p.poll() is not None:break
     continue
    if 'error' in v:raise RuntimeError(v['error'])
    if v.get('id')==1 and 'result' in v:
     send({'method':'initialized','params':{}});send({'id':2,'method':'thread/start','params':{'cwd':tmp,'ephemeral':True,'model':'gpt-5.1','approvalPolicy':'on-request','sandbox':'read-only'}})
    elif v.get('id')==2 and 'result' in v:
     send({'id':3,'method':'turn/start','params':{'threadId':v['result']['thread']['id'],'input':[{'type':'text','text':'Update isolated fixture todo.'}]}})
    method=v.get('method','');seen.append(method)
    if method=='mcpServer/elicitation/request':result='approval';break
    if method=='item/completed' and v.get('params',{}).get('item',{}).get('type')=='mcpToolCall':
     item=v['params']['item']
     if item.get('status')=='completed' and 'fixture updated' in json.dumps(item):
      executed+=1
      if executed==2:result='executed';break
    if method=='turn/completed':result='turn-ended';break
  finally:
   p.terminate()
   try:p.wait(timeout=5)
   except subprocess.TimeoutExpired:p.kill();p.wait()
   server.shutdown()
  print(json.dumps({'standing_permission':approve,'server':server_name,'result':result,'executed':executed,'requests':server.requests,'events':seen[-12:],'stderr':''.join(errs)[-1000:] if result not in ['approval','executed'] else ''}),flush=True)
  return result
assert probe(False)=='approval'
assert probe(True)=='executed'
assert probe(True, 'other')=='approval'
print('PASS: real Codex asks without the override and executes two isolated todo updates with it, while another server still asks; no credentials or live provider used.')
