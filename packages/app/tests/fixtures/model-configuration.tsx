import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { ModelConfigurationSettings } from '../../src/desktop/ModelConfigurationSettings';
import { ComposerAgentPicker } from '../../src/desktop/ComposerAgentPicker';
import { defaultSelection, type AgentSelection } from '../../src/desktop/agent-selection';
import type { ModelConfiguration } from '../../src/desktop/model-levels';
import '@freddai/ui/styles.css';
function Fixture() {
  const [configuration,setConfiguration]=useState<ModelConfiguration>({}), [selection,setSelection]=useState<AgentSelection>(defaultSelection);
  return <main style={{padding:16,maxWidth:1000,margin:'auto'}}><h1>Model configuration</h1><ModelConfigurationSettings configuration={configuration} onSave={async next=>setConfiguration(next)} accounts={[{id:'a1',name:'Work',provider:'claude'},{id:'a2',name:'Personal',provider:'codex'},{id:'a3',name:'Gmail',provider:'antigravity'}]} taskRouting={{chief:{accounts:['a1','a3'],level:'auto'},coding:{accounts:['a2','a1'],level:'auto'},research:{account:'gone',level:'smart'}}} onSaveTaskRouting={async()=>{}}/><section aria-label="Session controls" style={{marginTop:24}}><ComposerAgentPicker options={[]} agent="" onAgentChange={()=>{}} native={false} provider="claude" value={selection} onChange={setSelection}/></section><output aria-label="Session selection">{JSON.stringify(selection)}</output><output aria-label="Shared mapping">{JSON.stringify(configuration)}</output></main>;
}
createRoot(document.getElementById('root')!).render(<Fixture/>);
