import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ComposerAgentPicker } from './ComposerAgentPicker';
import { resetAccountUsage } from './useAccountUsage';
import type { Account } from './types';
import type { AgentSelection, Model } from './agent-selection';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const options = [{ id: 'b', label: 'Codex · Personal', provider: 'codex' }, { id: 'a', label: 'Claude · Work', provider: 'claude', color: '#ffaa44' }, { id: 'g', label: 'Gemini · Home', provider: 'gemini' }];
const narrow = () => vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
function Harness({ initial, save = vi.fn(), start = 'a' }: { initial?: AgentSelection; save?: (v: AgentSelection) => void; start?: string }) {
  const [value, setValue] = useState<AgentSelection>(initial ?? { agent: start, model: 'freddai-level:normal', effort: 'default' });
  return <ComposerAgentPicker options={options} agent={value.agent!} provider={options.find(o => o.id === value.agent)?.provider} native={false} value={value} onChange={v => { setValue(v); save(v); }} onAgentChange={(agent, model) => setValue({ agent, model, effort: 'default' })}/>;
}
const open = () => { fireEvent.click(screen.getByLabelText('Assistant and difficulty')); return screen.getByRole('dialog'); };
const custom = (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole('button', { name: /Custom/ }));
const noTextInputs = (dialog: HTMLElement) => { expect(dialog.querySelector('input')).toBeNull(); expect(screen.queryByLabelText('Custom model ID')).toBeNull(); };

it('wide: defaults to two columns (Assistant, Difficulty); Custom flips to Model and adds Thinking; ← Levels flips back', () => {
  const save = vi.fn(); render(<Harness save={save}/>);
  const dialog = open();
  expect(within(dialog).getByRole('heading', { name: 'Choose assistant and level' })).toBeTruthy();
  expect(dialog.querySelector('.composer-agent-columns')!.getAttribute('data-columns')).toBe('2');
  expect(dialog.getAttribute('data-columns')).toBe('2');
  for (const name of ['Assistant', 'Difficulty']) expect(within(dialog).getByRole('group', { name })).toBeTruthy();
  for (const name of ['Model', 'Thinking']) expect(within(dialog).queryByRole('group', { name })).toBeNull();
  expect(within(dialog).queryByRole('button', { name: 'Opus' })).toBeNull();
  custom(dialog);
  expect(save).not.toHaveBeenCalled();
  expect(within(dialog).getByRole('heading', { name: 'Choose assistant, model and thinking' })).toBeTruthy();
  expect(dialog.querySelector('.composer-agent-columns')!.getAttribute('data-columns')).toBe('3');
  for (const name of ['Assistant', 'Model', 'Thinking']) expect(within(dialog).getByRole('group', { name })).toBeTruthy();
  expect(within(within(dialog).getByRole('group', { name: 'Model' })).getAllByRole('button').map(b => b.textContent)).toEqual(['← Levels', 'Fable', 'Opus', 'Sonnet', 'Haiku']);
  fireEvent.click(within(dialog).getByRole('button', { name: '← Levels' }));
  expect(within(dialog).queryByRole('group', { name: 'Thinking' })).toBeNull();
  expect(within(dialog).getByRole('button', { name: 'Normal' }).getAttribute('aria-pressed')).toBe('true');
});
it('wide: opens flipped to models with three columns when the selection is already custom', () => {
  render(<Harness initial={{ agent: 'a', model: 'opus', effort: 'high' }}/>);
  const dialog = open();
  expect(dialog.querySelector('.composer-agent-columns')!.getAttribute('data-columns')).toBe('3');
  expect(within(dialog).getByRole('group', { name: 'Thinking' })).toBeTruthy();
  expect(within(dialog).getByRole('button', { name: 'Opus' }).getAttribute('aria-pressed')).toBe('true');
});
it('wide: Fable then High yields a concrete selection and summary', () => {
  const save = vi.fn(); render(<Harness save={save}/>);
  const dialog = open();
  expect(within(dialog).getByRole('button', { name: 'Smart' }).textContent).toContain('Fable');
  expect(within(dialog).getByRole('button', { name: 'Normal' }).getAttribute('aria-pressed')).toBe('true');
  custom(dialog);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Fable' }));
  expect(save).toHaveBeenLastCalledWith({ agent: 'a', model: 'fable', effort: 'default' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'High' }));
  expect(save).toHaveBeenLastCalledWith({ agent: 'a', model: 'fable', effort: 'high' });
  expect(screen.getByTestId('composer-agent-summary').textContent).toBe('Claude · High thinking');
  expect(screen.getByLabelText('Assistant and difficulty').textContent).toContain('High');
  expect(within(dialog).getAllByRole('button').filter(b => b.getAttribute('aria-pressed') === 'true' && ['Smart', 'Normal', 'Fast', 'Custom', 'Opus', 'Sonnet', 'Haiku', 'Fable'].includes(b.getAttribute('aria-label') || b.textContent || '')).length).toBe(1);
  noTextInputs(dialog);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('wide: clicking High on the Normal preset converts it to the concrete family', () => {
  const save = vi.fn(); render(<Harness save={save}/>);
  const dialog = open(); custom(dialog);
  expect(screen.getByTestId('composer-agent-summary').textContent).toBe('Claude · Normal · Default thinking');
  fireEvent.click(within(dialog).getByRole('button', { name: 'High' }));
  expect(save).toHaveBeenCalledWith({ agent: 'a', model: 'opus', effort: 'high' });
});
it('wide: switching assistant stays on the same view and Codex presets show the mapped effort', () => {
  render(<Harness/>);
  const dialog = open();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Codex · Personal' }));
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(within(dialog).getByRole('button', { name: 'Smart' }).textContent).toContain('Astra · Medium');
  expect(screen.getByTestId('composer-agent-summary').textContent).toBe('Codex · Normal · Medium thinking');
});
it('wide: a provider without models has no concrete models and no thinking buttons', () => {
  render(<Harness start="g"/>);
  const dialog = open();
  expect(within(dialog).getByRole('group', { name: 'Difficulty' }).querySelectorAll('button').length).toBe(3);
  expect(within(dialog).queryByRole('button', { name: /Custom/ })).toBeNull();
  expect(within(dialog).queryByRole('button', { name: 'Opus' })).toBeNull();
  expect(within(dialog).getByRole('button', { name: 'Smart' }).textContent).toContain('Provider default');
});
it('narrow: groups assistants and advances to difficulty, saving the new assistant before closing', () => {
  narrow(); const save = vi.fn(); render(<Harness save={save}/>);
  const dialog = open();
  expect(within(dialog).getAllByRole('heading', { level: 3 }).map(e => e.textContent)).toEqual(['Claude Code', 'Codex', 'Gemini CLI (legacy)']);
  const claudeName = within(screen.getByRole('button', { name: 'Claude · Work' })).getByText('Claude · Work');
  expect(claudeName.style.color).toBe('rgb(255, 170, 68)');
  fireEvent.click(screen.getByRole('button', { name: 'Codex · Personal' }));
  expect(screen.getByRole('dialog').textContent).toContain('Step 2 of 2 · Codex · Personal');
  fireEvent.click(screen.getByRole('button', { name: 'Fast' }));
  expect(save).toHaveBeenCalledWith({ agent: 'b', model: 'freddai-level:fast', effort: 'default' });
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('narrow: Custom goes difficulty, model, thinking with taps only', () => {
  narrow(); const save = vi.fn(); render(<Harness save={save}/>);
  const dialog = open();
  fireEvent.click(screen.getByRole('button', { name: 'Claude · Work' }));
  fireEvent.click(screen.getByRole('button', { name: /Custom/ }));
  expect(dialog.textContent).toContain('Step 3 of 5');
  noTextInputs(dialog);
  fireEvent.click(screen.getByRole('button', { name: 'Fable' }));
  expect(save).toHaveBeenLastCalledWith({ agent: 'a', model: 'fable', effort: 'default' });
  expect(dialog.textContent).toContain('Step 4 of 5');
  noTextInputs(dialog);
  fireEvent.click(screen.getByRole('button', { name: 'High' }));
  expect(save).toHaveBeenLastCalledWith({ agent: 'a', model: 'fable', effort: 'high' });
  fireEvent.click(screen.getByRole('button', { name: 'Standard' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('narrow: a provider without models has no Custom step', () => {
  narrow(); render(<Harness start="g"/>);
  open(); fireEvent.click(screen.getByRole('button', { name: 'Gemini · Home' }));
  expect(screen.queryByRole('button', { name: /Custom/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Smart' })).toBeTruthy();
});
it('can choose the current assistant, go back, or cancel without a difficulty change', () => {
  narrow(); const onChange = vi.fn(), onAgentChange = vi.fn();
  render(<ComposerAgentPicker options={options} agent="a" provider="claude" native={false} value={{ model: '', effort: 'default' }} onChange={onChange} onAgentChange={onAgentChange}/>);
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Claude · Work' }));
  fireEvent.click(screen.getByRole('button', { name: /Back to assistants/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(onChange).not.toHaveBeenCalled(); expect(onAgentChange).not.toHaveBeenCalled();
});
it('does not open while disabled', () => {
  render(<ComposerAgentPicker options={options} agent="a" provider="claude" native={false} value={{ model: '', effort: 'default' }} onChange={vi.fn()} onAgentChange={vi.fn()} disabled/>);
  fireEvent.click(screen.getByLabelText('Assistant and difficulty'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

const speedGroup = (dialog: HTMLElement) => within(dialog).queryByRole('group', { name: 'Speed' });
it('wide: Fable shows a Speed group; Fast mode sets speed and extends the summary', () => {
  const save = vi.fn(); render(<Harness save={save}/>);
  const dialog = open(); custom(dialog);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Fable' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'High' }));
  const group = speedGroup(dialog)!;
  expect(within(group).getByRole('button', { name: 'Standard' }).getAttribute('aria-pressed')).toBe('true');
  expect(group.textContent).toContain('Opus and Fable only');
  fireEvent.click(within(group).getByRole('button', { name: /Fast mode/ }));
  expect(save).toHaveBeenLastCalledWith({ agent: 'a', model: 'fable', effort: 'high', speed: 'fast' });
  expect(screen.getByTestId('composer-agent-summary').textContent).toBe('Claude · High thinking · Fast mode');
  expect(screen.getByLabelText('Assistant and difficulty').textContent).toContain('High · Fast');
  fireEvent.click(within(speedGroup(dialog)!).getByRole('button', { name: 'Standard' }));
  expect(save.mock.lastCall![0].speed).toBeUndefined();
});
it('wide: choosing Sonnet hides Speed and drops a fast selection', () => {
  const save = vi.fn(); render(<Harness initial={{ agent: 'a', model: 'fable', effort: 'default', speed: 'fast' }} save={save}/>);
  const dialog = open();
  expect(speedGroup(dialog)).not.toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Sonnet' }));
  expect(save.mock.lastCall![0].speed).toBeUndefined();
  expect(screen.getByTestId('composer-agent-summary').textContent).not.toContain('Fast mode');
});
it('wide: Speed on the Normal preset keeps the preset', () => {
  const save = vi.fn(); render(<Harness save={save}/>);
  const dialog = open(); custom(dialog);
  fireEvent.click(within(speedGroup(dialog)!).getByRole('button', { name: /Fast mode/ }));
  expect(save).toHaveBeenLastCalledWith({ agent: 'a', model: 'freddai-level:normal', effort: 'default', speed: 'fast' });
  fireEvent.click(within(dialog).getByRole('button', { name: '← Levels' }));
  expect(within(dialog).getByRole('button', { name: 'Normal' }).getAttribute('aria-pressed')).toBe('true');
});
it('wide: Codex shows Speed only when the catalog model has a priority service tier', async () => {
  const tier = { id: 'priority', name: 'Fast', description: '2x speed, increased usage' };
  const base = { supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] };
  const withTier: Model[] = [{ model: 'gpt-x', displayName: 'GPT X', isDefault: true, ...base, serviceTiers: [tier] }];
  const without: Model[] = [{ model: 'gpt-x', displayName: 'GPT X', isDefault: true, ...base }];
  const mount = (models: Model[]) => render(<ComposerAgentPicker options={options} agent="b" provider="codex" native value={{ agent: 'b', model: 'gpt-x', effort: 'default' }} onChange={vi.fn()} onAgentChange={vi.fn()} loadModels={async () => models}/>);
  mount(withTier);
  let dialog = open();
  const group = await within(dialog).findByRole('group', { name: 'Speed' });
  expect(group.textContent).toContain('Fast mode');
  expect(group.textContent).toContain('2x speed, increased usage');
  cleanup(); mount(without);
  dialog = open();
  await within(dialog).findByRole('button', { name: 'GPT X' });
});
it('narrow: Custom, Fable, High then a Speed step', () => {
  narrow(); const save = vi.fn(); render(<Harness save={save}/>);
  const dialog = open();
  fireEvent.click(screen.getByRole('button', { name: 'Claude · Work' }));
  fireEvent.click(screen.getByRole('button', { name: /Custom/ }));
  expect(dialog.textContent).toContain('Step 3 of 5');
  fireEvent.click(screen.getByRole('button', { name: 'Fable' }));
  fireEvent.click(screen.getByRole('button', { name: 'High' }));
  expect(screen.getByRole('dialog').textContent).toContain('Step 5 of 5');
  fireEvent.click(screen.getByRole('button', { name: /Fast mode/ }));
  expect(save).toHaveBeenLastCalledWith({ agent: 'a', model: 'fable', effort: 'high', speed: 'fast' });
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('narrow: Sonnet skips the Speed step', () => {
  narrow(); render(<Harness/>);
  open(); fireEvent.click(screen.getByRole('button', { name: 'Claude · Work' }));
  fireEvent.click(screen.getByRole('button', { name: /Custom/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Sonnet' }));
  fireEvent.click(screen.getByRole('button', { name: 'High' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('selects Ultracode from the Claude thinking column', () => {
  const save = vi.fn(); render(<Harness save={save}/>);
  const dialog = open(); custom(dialog);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Ultracode (Extra high + workflows)' }));
  expect(save).toHaveBeenLastCalledWith({ agent: 'a', model: 'opus', effort: 'ultracode' });
});

it.each(['Smart', 'Fast'])('keeps %s selected when switching providers', level => {
  render(<Harness/>);
  const dialog = open();
  const preset = within(dialog).getByRole('button', { name: level });
  fireEvent.click(preset);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Codex · Personal' }));
  expect(preset.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByLabelText('Assistant and difficulty').textContent).toContain(level);
});

it('selects an Ollama tag from the host catalog without a difficulty step', async () => {
  const tag = 'local/model:q4';
  const save = vi.fn();
  render(<ComposerAgentPicker options={[]} agent="" provider="ollama" native={false}
    value={{ model: '', effort: 'default' }} onAgentChange={vi.fn()} onChange={save}
    loadModels={async () => [{ model: tag, displayName: tag, supportedReasoningEfforts: [] }]}/>);
  const dialog = open();
  expect(within(dialog).queryByRole('group', { name: 'Difficulty' })).toBeNull();
  fireEvent.click(await within(dialog).findByRole('button', { name: tag }));
  expect(save).toHaveBeenCalledWith({ model: tag, effort: 'default', speed: undefined });
});
it('shows the keyboard shortcut hint only when shortcutHints is set', () => {
  const props = { options, agent: 'a', provider: 'claude', native: false, value: { agent: 'a', model: 'freddai-level:normal', effort: 'default' }, onChange: vi.fn(), onAgentChange: vi.fn() };
  const { unmount } = render(<ComposerAgentPicker {...props}/>);
  expect(open().querySelector('.composer-agent-hint')).toBeNull();
  unmount(); cleanup();
  render(<ComposerAgentPicker {...props} shortcutHints/>);
  const hint = open().querySelector('.composer-agent-hint')!;
  expect(hint.textContent).toContain('⌥⌘↑');
  expect(hint.textContent).toContain('⌥⌘→');
});
it('missing connection: warning chip asks to choose a connection, still opens, and picking calls onAgentChange', () => {
  const onAgentChange = vi.fn();
  render(<ComposerAgentPicker options={options} agent="" missing native={false} value={{ model: '', effort: 'default' }} onChange={vi.fn()} onAgentChange={onAgentChange}/>);
  const trigger = screen.getByRole('button', { name: 'Connection removed. Choose a connection to continue.' });
  expect(trigger.getAttribute('data-warning')).toBe('true');
  expect(trigger.textContent).toBe('Choose connection');
  expect(screen.queryByLabelText('Assistant and difficulty')).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Claude · Work' }));
  expect(onAgentChange).toHaveBeenCalledWith('a', expect.any(String));
});
it('a chosen connection renders the normal chip without a warning', () => {
  render(<Harness/>);
  expect(screen.getByLabelText('Assistant and difficulty').getAttribute('data-warning')).toBeNull();
});

it('shows a usage ring and "% left" text per account row and in the trigger; accounts without usage show nothing extra', () => {
  const accts: Account[] = [{ id: 'u', name: 'LC', provider: 'codex', color: '#59b99a' }, { id: 'n', name: 'RS', provider: 'claude', color: '#d99573' }, { id: 'o', name: 'Ollama', provider: 'ollama', color: '#999' }];
  resetAccountUsage({ u: { usage: { windows: [{ label: 'Weekly', used_percent: 25, resets_at: Date.now() / 1000 + 4 * 86400 + 600 }], checked_at: Date.now() } } });
  const opts = accts.map(a => ({ id: a.id, label: `${a.provider} · ${a.name}`, account: a }));
  render(<ComposerAgentPicker options={opts} agent="u" provider="codex" account={accts[0]} native={false} value={{ model: 'freddai-level:normal', effort: 'default' }} onChange={vi.fn()} onAgentChange={vi.fn()}/>);
  expect(screen.getByLabelText('Assistant and difficulty').querySelector('.usage-ring-fill')).toBeTruthy();
  const dialog = open();
  const row = within(dialog).getByRole('button', { name: 'codex · LC' });
  expect(row.querySelector('.usage-ring-fill')?.getAttribute('stroke')).toBe('#59b99a');
  expect(row.textContent).toMatch(/75% left · 4 days/);
  const none = within(dialog).getByRole('button', { name: 'claude · RS' });
  expect(none.querySelector('.usage-ring')).toBeNull();
  expect(none.textContent).not.toMatch(/left|Retrieving/);
  expect(within(dialog).getByRole('button', { name: 'ollama · Ollama' }).textContent).toMatch(/Unlimited/);
  resetAccountUsage();
});
it('auto: shows the Auto marker with the reason as the trigger title, and neither without it', () => {
  const props = { options, agent: 'a', provider: 'claude', native: false, value: { agent: 'a', model: 'freddai-level:normal', effort: 'default' }, onChange: vi.fn(), onAgentChange: vi.fn() };
  const { rerender } = render(<ComposerAgentPicker {...props} auto={{ reason: 'picked LC over RS Luc' }}/>);
  expect(screen.getByTestId('composer-agent-auto').textContent).toBe('Auto');
  expect(screen.getByLabelText('Assistant and difficulty').getAttribute('title')).toBe('Auto: picked LC over RS Luc');
  rerender(<ComposerAgentPicker {...props}/>);
  expect(screen.queryByTestId('composer-agent-auto')).toBeNull();
  expect(screen.getByLabelText('Assistant and difficulty').getAttribute('title')).toBeNull();
});


it('ollama trigger never says Custom: hand-picked model, dispatched model for a level alias, and today\'s text before any turn', () => {
  const props = { options: [{ id: 'o', label: 'Ollama', provider: 'ollama' }], agent: 'o', provider: 'ollama', native: false, onChange: vi.fn(), onAgentChange: vi.fn() };
  const trigger = () => screen.getByLabelText('Assistant and difficulty');
  const { rerender } = render(<ComposerAgentPicker {...props} value={{ agent: 'o', model: 'gemma4:12b-mlx', effort: 'default' }}/>);
  expect(trigger().textContent).toBe('Ollama · gemma4:12b-mlx');
  rerender(<ComposerAgentPicker {...props} value={{ agent: 'o', model: 'freddai-level:fast', effort: 'default' }} dispatchedModel="hf.co/LiquidAI/LFM2-1.2B-Tool-GGUF:Q4_K_M"/>);
  expect(trigger().textContent).toBe('Ollama · LFM2-1.2B-Tool:Q4_K_M');
  expect(trigger().getAttribute('title')).toBe('hf.co/LiquidAI/LFM2-1.2B-Tool-GGUF:Q4_K_M');
  expect(trigger().getAttribute('aria-description')).toBe('hf.co/LiquidAI/LFM2-1.2B-Tool-GGUF:Q4_K_M');
  rerender(<ComposerAgentPicker {...props} value={{ agent: 'o', model: 'freddai-level:fast', effort: 'default' }}/>);
  expect(trigger().textContent).toBe('Ollama · Choose model');
  expect(trigger().textContent).not.toMatch(/Custom/);
});
it('says which level the account cannot run, once its model list is known', async () => {
  const codex: Account = { id: 'cx', name: 'Codex', provider: 'codex', color: '#fff' } as Account;
  const loadModels = async () => [{ model: 'gpt-6-luna', displayName: 'Luna', supportedReasoningEfforts: [], resolvedFamilies: ['luna'] }] as unknown as Model[];
  render(<ComposerAgentPicker options={[{ id: 'cx', label: 'Codex', provider: 'codex' }]} agent="cx" provider="codex" account={codex} native={false} loadModels={loadModels} value={{ agent: 'cx', model: 'freddai-level:normal', effort: 'default' }} onChange={() => {}} onAgentChange={() => {}} />);
  const dialog = open();
  expect((await within(dialog).findAllByText('No Astra on this account · use Custom')).length).toBeGreaterThan(0);
  expect(within(dialog).queryByText(/not available|unavailable/i)).toBeNull();
});
