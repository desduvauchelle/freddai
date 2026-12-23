import json,sys
d=json.load(open(sys.argv[1])); r=d['probe']['round2']; p=d['probe']
print('commits/s',p['react']['commitsPerSec'],'renderMs/s',r['renderMsPerSec'],r['commitRenderMs'],'tiles/HomeView render',r['tilesPerHomeViewRender'])
print('triggers',json.dumps(r['commitTriggers']))
for k,v in r['changedByComponent'].items():
    if k in('DesktopWorkspace','HomeView','ConversationPane'): print(k, v['renders'], 'props',v['props'], 'hooks',v['hooks'])
print({k:v for k,v in p['react']['namedPerSec'].items() if k in ('DesktopWorkspace','HomeView','StudioHome','ConversationPane','ThreadTranscript','ProjectTile','MessageFrame','MessageMarkdown2')})
