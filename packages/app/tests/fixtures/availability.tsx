// Disposable fixture: the real picker, footer, Usage screen, level settings and message queue, fed with the replies the host gave on
// 2026-12-22 (a limited Claude usage check, a free Codex plan without Astra, Ollama not running). Touches no real host.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ComposerAgentPicker } from '../../src/desktop/ComposerAgentPicker';
import { AccountOverview } from '../../src/desktop/AccountOverview';
import { UsageFooter } from '../../src/desktop/UsageFooter';
import { useAccountUsagePoller } from '../../src/desktop/useAccountUsage';
import { ModelConfigurationSettings } from '../../src/desktop/ModelConfigurationSettings';
import { MessageQueue } from '../../src/desktop/MessageQueue';
import { empty, type Account } from '../../src/desktop/types';
import type { AgentSelection } from '../../src/desktop/agent-selection';
import '@freddai/ui/styles.css';
import '../../src/desktop/desktop.css';

const now = Date.now(), H = 3600_000;
const usage: Record<string, unknown> = {
  claude1: { plan: 'max', checked_at: now - 7 * H, windows: [{ label: 'Weekly', used_percent: 76, resets_at: (now + 1.3 * H) / 1000 }],
    read_error: 'Claude is limiting how often usage can be checked (HTTP 429). This is not your plan limit, and the agent can still be used. Freddai can check again after 07:53.' },
  claude2: { plan: 'max', checked_at: now, windows: [{ label: 'Weekly', used_percent: 62, resets_at: (now + 48 * H) / 1000 }] },
  codex2: { plan: 'free', checked_at: now, windows: [{ label: 'Weekly', used_percent: 22, resets_at: (now + 90 * H) / 1000 }] },
};
const luna = ['gpt-6-luna', 'gpt-5.6-luna'].map(model => ({ id: model, model, name: model, displayName: model, resolvedFamilies: ['luna'], supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }));
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: () => 0,
  invoke: async (command: string, args: { account?: string; id?: string }) => {
    const id = args?.account ?? args?.id ?? '';
    if (command === 'account_usage') { if (usage[id]) return usage[id]; throw 'Start Ollama on the host computer and try again'; }
    if (command === 'account_models') return id === 'codex2' ? luna : [];
    return null;
  },
};
const accounts = [
  { id: 'claude1', name: 'Claude · One', provider: 'claude', color: '#d97757' }, { id: 'claude2', name: 'Claude · Two', provider: 'claude', color: '#d97757' },
  { id: 'codex2', name: 'Codex · Free', provider: 'codex', color: '#7aa2f7' }, { id: 'ollama', name: 'Ollama', provider: 'ollama', color: '#999' },
] as Account[];
const queue = { session: 't', paused: true, pause_reason: 'usage_wait', messages: [{ id: 'q', prompt: 'Continue with the next step', options: {} }],
  error: "Waiting for usage: no allowed agent has a recent usage reading above its reserve: Claude · Two has 4% left; Claude · One was last read 6h ago at 24% left. It is sent automatically once an allowed agent has room. Resume sends it now on this thread's own agent." };
function App() {
  const [value, setValue] = useState<AgentSelection>({ agent: 'codex2', model: 'freddai-level:normal', effort: 'default' });
  useAccountUsagePoller(accounts, true);
  const view = new URLSearchParams(location.search).get('view');
  if (view === 'usage') return <AccountOverview db={{ ...empty, accounts }} native onManage={() => {}}/>;
  if (view === 'levels') return <ModelConfigurationSettings accounts={accounts.filter(a => a.provider === 'codex')} providers={['codex']} loadModels={async () => luna as never} onSave={async () => {}}/>;
  return <div style={{ display: 'grid', gap: 24, padding: 24, paddingTop: view === 'picker' ? 520 : 24 }}>
    {view !== 'picker' && <MessageQueue queue={queue} active={false} disabled={false} canSteer onAction={() => {}}/>}
    <ComposerAgentPicker options={accounts.map(a => ({ id: a.id, label: a.name, provider: a.provider, color: a.color }))} agent={value.agent!} provider={accounts.find(a => a.id === value.agent)?.provider}
      account={accounts.find(a => a.id === value.agent)} native value={value} onChange={setValue} onAgentChange={(agent, model) => setValue({ agent, model, effort: 'default' })}/>
    <UsageFooter accounts={accounts} onOpen={() => {}}/>
  </div>;
}
createRoot(document.getElementById('root')!).render(<App/>);
