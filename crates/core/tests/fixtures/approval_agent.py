import sys,json,os
# Codex app-server stand-in: three chained approval requests (91 command, 92 command, 93 file change).
# Every decision the host sends back is appended to $FIXTURE_LOG as {"id":..,"decision":..}.
log = sys.argv[1] if len(sys.argv) > 1 else os.environ['FIXTURE_LOG']
expected_sandbox = sys.argv[2] if len(sys.argv) > 2 else None
chain={91:('item/commandExecution/requestApproval',{'command':'echo one'}),
       92:('item/commandExecution/requestApproval',{'command':'echo two'}),
       93:('item/fileChange/requestApproval',{'reason':'write'})}
if os.environ.get('FIXTURE_MCP_APPROVAL'):
 def mcp(server, tool, persist=('session', 'always')):
  return ('mcpServer/elicitation/request', {'threadId':'provider-session','serverName':server,
    '_meta':{'codex_approval_kind':'mcp_tool_call','tool_name':tool,'persist':list(persist)}})
 chain={91:mcp('freddai_computer','computer_open_url'),
        92:mcp('freddai_computer','computer_windows'),
        93:mcp('freddai_computer','computer_open_url'),
        94:mcp('freddai_computer','computer_windows', ()),
        95:mcp('other','computer_windows')}
def out(v): print(json.dumps(v),flush=True)
def ask(i):
 method,params=chain[i]
 out({'id':i,'method':method,'params':params})
for line in sys.stdin:
 v=json.loads(line)
 if v.get('method')=='initialize':out({'id':1,'result':{}})
 elif v.get('method') in ['thread/start','thread/resume']:
  if expected_sandbox:
   assert v['params']['sandbox'] == expected_sandbox, v
   assert v['params']['approvalPolicy'] == ('never' if expected_sandbox == 'danger-full-access' else 'on-request'), v
  out({'id':2,'result':{'thread':{'id':'provider-session'}}})
 elif v.get('method')=='turn/start':
  out({'id':3,'result':{'turn':{'id':'turn'}}})
  ask(91)
 elif v.get('id') in chain and 'result' in v:
  result = v['result']
  decision = result.get('decision', result.get('action'))
  if result.get('_meta', {}).get('persist') == 'session': decision = 'acceptForSession'
  with open(log,'a') as f: f.write(json.dumps({'id':v['id'],'decision':decision})+'\n')
  if v['id']+1 in chain: ask(v['id']+1)
  else:
   out({'method':'item/completed','params':{'item':{'id':'message','type':'agentMessage','text':'done'}}})
   out({'method':'turn/completed','params':{'turn':{'status':'completed'}}})
