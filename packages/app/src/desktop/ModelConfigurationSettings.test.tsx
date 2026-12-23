import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelConfigurationSettings } from './ModelConfigurationSettings';
afterEach(cleanup);
it('shows a provider-by-level table and saves the shared configuration', async () => {
  const onSave=vi.fn().mockResolvedValue(undefined);
  render(<ModelConfigurationSettings onSave={onSave}/>);
  expect(screen.getByRole('columnheader',{name:'Smart'})).toBeTruthy();
  expect(screen.getByRole('columnheader',{name:'Normal'})).toBeTruthy();
  expect(screen.getByRole('columnheader',{name:'Fast'})).toBeTruthy();
  const input=screen.getByDisplayValue('astra');
  fireEvent.change(input,{target:{value:'sol'}});
  fireEvent.click(screen.getByRole('button',{name:'Save model configuration'}));
  await waitFor(()=>expect(onSave).toHaveBeenCalledWith(expect.objectContaining({codex:expect.objectContaining({smart:{family:'sol',effort:'medium'}})})));
  expect(await screen.findByRole('status')).toHaveProperty('textContent','Model configuration saved for all devices.');
});
it('retains edits after a failed save and exposes the failure', async () => {
  render(<ModelConfigurationSettings onSave={async()=>{throw new Error('Disconnected');}}/>);
  fireEvent.change(screen.getByDisplayValue('astra'),{target:{value:'luna'}});
  fireEvent.click(screen.getByRole('button',{name:'Save model configuration'}));
  expect((await screen.findByRole('alert')).textContent).toContain('Disconnected');
  expect((screen.getByLabelText('Codex Smart model') as HTMLInputElement).value).toBe('luna');
});
const accounts=[{id:'a1',name:'Work',provider:'claude'},{id:'a2',name:'Home',provider:'codex'},{id:'a3',name:'Spare',provider:'gemini'}];
const sel=(n:string)=>screen.getByLabelText(n) as HTMLSelectElement;
const CHIEF='Master Chief and project managers';
const add=(label:string,id:string)=>fireEvent.change(sel(`Add an agent for ${label} tasks`),{target:{value:id}});
it('renders task rows with defaults and an agent control on every row including chief', () => {
  render(<ModelConfigurationSettings accounts={accounts} onSave={vi.fn()} onSaveTaskRouting={vi.fn()}/>);
  for (const l of ['Coding','Research and planning','Writing and comms','Everything else']) { expect(sel(`Add an agent for ${l} tasks`).selectedOptions[0].textContent).toBe('Project default'); expect(sel(`${l} difficulty`).value).toBe('auto'); }
  expect(sel(`Add an agent for ${CHIEF} tasks`).selectedOptions[0].textContent).toBe('Each thread’s own agent');
  expect(sel(`${CHIEF} difficulty`).selectedOptions[0].textContent).toBe('Thread setting');
});
it('explains how Auto difficulty works', () => {
  render(<ModelConfigurationSettings accounts={accounts} onSave={vi.fn()} onSaveTaskRouting={vi.fn()}/>);
  expect(screen.getByText('How Auto difficulty works')).toBeTruthy();
  expect(screen.getByText('Fast: one small, fully specified change.')).toBeTruthy();
  expect(screen.getByText(/Choose which agents may handle each kind, in order of preference/)).toBeTruthy();
});
it('renders stored routing in order, and a legacy {account} as one item', () => {
  render(<ModelConfigurationSettings accounts={accounts} taskRouting={{coding:{accounts:['a2','a1'],level:'smart'},research:{account:'a3',level:'auto'}}} onSave={vi.fn()} onSaveTaskRouting={vi.fn()}/>);
  const items=within(screen.getByLabelText('Move Codex · Home up for Coding tasks').closest('ol') as HTMLElement).getAllByRole('listitem');
  expect(items.map(i=>i.textContent)).toEqual([expect.stringContaining('Codex · Home'),expect.stringContaining('Claude · Work')]);
  expect(sel('Coding difficulty').value).toBe('smart');
  expect(screen.getByLabelText('Remove Gemini · Spare from Research and planning tasks')).toBeTruthy();
  expect(screen.getAllByText(/Freddai uses the first one unless it is running low/)).toHaveLength(1);
});
it('adds, reorders (keeping focus) and removes agents, then saves whole routing with defaults stripped', async () => {
  const onSaveTaskRouting=vi.fn().mockResolvedValue(undefined);
  render(<ModelConfigurationSettings accounts={accounts} taskRouting={{writing:{account:null,level:'fast'}}} onSave={vi.fn()} onSaveTaskRouting={onSaveTaskRouting}/>);
  add('Coding','a1'); add('Coding','a2'); add('Coding','a3');
  expect(screen.queryByLabelText('Add an agent for Coding tasks')).toBeNull();
  fireEvent.click(screen.getByLabelText('Move Gemini · Spare up for Coding tasks'));
  expect(document.activeElement).toBe(screen.getByLabelText('Move Gemini · Spare up for Coding tasks'));
  fireEvent.click(screen.getByLabelText('Remove Claude · Work from Coding tasks'));
  add(CHIEF,'a2');
  fireEvent.change(sel(`${CHIEF} difficulty`),{target:{value:'smart'}});
  fireEvent.click(screen.getByRole('button',{name:'Save task preferences'}));
  await waitFor(()=>expect(onSaveTaskRouting).toHaveBeenCalledWith({chief:{accounts:['a2'],level:'smart'},coding:{accounts:['a3','a2'],level:'auto'},writing:{accounts:[],level:'fast'}}));
  expect(await screen.findByText('Task preferences saved for all devices.')).toBeTruthy();
});
it('shows the backend error and reverts when a task routing save is rejected', async () => {
  render(<ModelConfigurationSettings accounts={accounts} onSave={vi.fn()} onSaveTaskRouting={async()=>{throw new Error('unknown account a9');}}/>);
  add('Coding','a1');
  fireEvent.click(screen.getByRole('button',{name:'Save task preferences'}));
  expect((await screen.findByRole('alert')).textContent).toContain('unknown account a9');
  expect(screen.queryByLabelText('Remove Claude · Work from Coding tasks')).toBeNull();
});
it('shows an unavailable agent, drops it from the payload and says so', async () => {
  const onSaveTaskRouting=vi.fn().mockResolvedValue(undefined);
  render(<ModelConfigurationSettings accounts={accounts} taskRouting={{research:{accounts:['gone','a1'],level:'auto'}}} onSave={vi.fn()} onSaveTaskRouting={onSaveTaskRouting}/>);
  expect(screen.getByText('Agent no longer exists; it is removed when you save')).toBeTruthy();
  expect(screen.getByLabelText('Remove Unavailable agent from Research and planning tasks')).toBeTruthy();
  fireEvent.change(sel('Research and planning difficulty'),{target:{value:'fast'}});
  fireEvent.click(screen.getByRole('button',{name:'Save task preferences'}));
  await waitFor(()=>expect(onSaveTaskRouting).toHaveBeenCalledWith({research:{accounts:['a1'],level:'fast'}}));
  expect(await screen.findByText(/Removed 1 agent that no longer exists\./)).toBeTruthy();
});
it('legacy mode: one agent per row, no chief agent, legacy payload and update line', async () => {
  const onSaveTaskRouting=vi.fn().mockResolvedValue(undefined);
  render(<ModelConfigurationSettings accounts={accounts} multiAgentRouting={false} taskRouting={{chief:{accounts:['a1'],level:'auto'}}} onSave={vi.fn()} onSaveTaskRouting={onSaveTaskRouting}/>);
  expect(screen.getByText('Update Freddai on your Mac to choose several agents per task.')).toBeTruthy();
  expect(screen.queryByLabelText(`Add an agent for ${CHIEF} tasks`)).toBeNull();
  fireEvent.change(sel('Coding agent'),{target:{value:'a2'}});
  fireEvent.click(screen.getByRole('button',{name:'Save task preferences'}));
  await waitFor(()=>expect(onSaveTaskRouting).toHaveBeenCalledWith({coding:{account:'a2',level:'auto'}}));
});
it('shows account-specific host resolutions and checks the selected effort', async () => {
  const loadModels = async (id: string) => id === 'work' ? [{
    model: 'fixture-v4', displayName: 'Fixture', resolvedFamilies: ['astra'],
    supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
  }] : [];
  render(<ModelConfigurationSettings accounts={['work','home'].map(id => ({ id, name: id, provider: 'codex' }))} loadModels={loadModels} onSave={vi.fn()}/>);
  expect(await screen.findByText('work · Uses fixture-v4')).toBeTruthy();
  expect(screen.getAllByText(/^home · This account lists no models right now/)).toHaveLength(3);
  fireEvent.change(screen.getByLabelText('Codex Smart reasoning effort'), { target: { value: 'high' } });
  expect(screen.queryByText('work · Uses fixture-v4')).toBeNull();
});
it('names the models an account does have when its plan lacks the level family', async () => {
  // The real case: a free Codex plan with only Luna models while every level uses Astra.
  const luna = [{ model: 'gpt-6-luna', displayName: 'Luna', resolvedFamilies: ['luna'], supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }];
  render(<ModelConfigurationSettings accounts={[{ id: 'rs', name: 'RS', provider: 'codex' }]} loadModels={async () => luna} onSave={vi.fn()} configuration={{ codex: { smart: { family: 'astra', effort: 'medium' }, normal: { family: 'astra', effort: 'medium' }, fast: { family: 'luna', effort: 'medium' } } }}/>);
  expect(await screen.findAllByText("RS · No astra model on this account's plan (it has: gpt-6-luna). Pick one of these with Custom, or use another account.")).toHaveLength(2);
  expect(screen.getByText('RS · Uses gpt-6-luna')).toBeTruthy();
});
it('keeps disabled preferences when saving and excludes them from agent choices', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  render(<ModelConfigurationSettings accounts={accounts.map(a => ({...a, disabled: a.id === 'a1'}))}
    taskRouting={{coding:{accounts:['a1'],level:'smart'}}} onSave={vi.fn()} onSaveTaskRouting={save}/>);
  expect(screen.getByText('Claude · Work (disabled)')).toBeTruthy();
  expect(screen.queryByRole('option', {name: /Claude · Work/})).toBeNull();
  add('Coding', 'a2');
  fireEvent.click(screen.getByRole('button', {name:'Save task preferences'}));
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0][0].coding.accounts).toEqual(['a1','a2']);
});
describe('task route warnings', () => {
  const pool = accounts.map(a => ({ ...a, disabled: a.id === 'a3' }));
  it('warns when a category points only at a disabled agent', () => {
    render(<ModelConfigurationSettings accounts={pool} taskRouting={{research:{accounts:['a3'],level:'auto'}}} onSave={vi.fn()} onSaveTaskRouting={vi.fn()}/>);
    expect(screen.getByTestId('task-route-warning-research').textContent).toBe('Needs attention');
    expect(screen.getByText('No working agent: Gemini · Spare is disabled. Tasks of this kind will use your Coding or Everything else agents until you fix this.')).toBeTruthy();
  });
  it('shows no badge on healthy categories', () => {
    render(<ModelConfigurationSettings accounts={pool} taskRouting={{coding:{accounts:['a1'],level:'auto'}}} onSave={vi.fn()} onSaveTaskRouting={vi.fn()}/>);
    expect(screen.queryByTestId(/task-route-warning-/)).toBeNull();
  });
  it('says a disabled agent is skipped when another one still works', () => {
    render(<ModelConfigurationSettings accounts={pool} taskRouting={{research:{accounts:['a1','a3'],level:'auto'}}} onSave={vi.fn()} onSaveTaskRouting={vi.fn()}/>);
    expect(screen.getByTestId('task-route-warning-research')).toBeTruthy();
    expect(screen.getByText('Gemini · Spare is disabled and will be skipped.')).toBeTruthy();
    expect(screen.queryByText(/No working agent/)).toBeNull();
  });
});
