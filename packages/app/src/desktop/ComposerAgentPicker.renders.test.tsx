// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ComposerAgentPicker } from './ComposerAgentPicker';
import { useAgentPickerProps } from './useAgentPickerProps';
import type { AgentSelection } from './agent-selection';
import type { Account } from './types';

afterEach(cleanup);
const account = (id: string, name = id): Account => ({ id, name, provider: 'claude', color: '#fff' }) as Account;
const A = account('a', 'Work'), B = account('b', 'Home');
const selection: AgentSelection = { agent: 'a', model: 'freddai-level:normal', effort: 'default' };

const pickerRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock('./useModelCatalog', () => ({ useModelCatalog: () => { pickerRenders.n++; return { models: [], error: null }; } }));
afterEach(() => { pickerRenders.n = 0; });

/** Mirrors ConversationPane: rebuilds the account list and an inline onSelection on every render, as a snapshot push does. */
function Pane({ accounts, onSelect, value = selection }: { accounts: Account[]; onSelect: (v: AgentSelection) => void; value?: AgentSelection }) {
  const picker = useAgentPickerProps(accounts, v => onSelect(v));
  return <ComposerAgentPicker options={picker.options} agent={value.agent!} onAgentChange={picker.onAgentChange} account={accounts[0]} native={false} value={value} onChange={picker.onChange} />;
}

describe('ComposerAgentPicker renders', () => {
  it('does not re-render when the parent re-renders with a new but equal accounts array and inline handlers', () => {
    const { rerender } = render(<Pane accounts={[A, B]} onSelect={() => {}} />);
    const before = pickerRenders.n;
    expect(before).toBeGreaterThan(0);
    rerender(<Pane accounts={[A, B]} onSelect={() => {}} />);
    rerender(<Pane accounts={[A, B]} onSelect={() => {}} />);
    expect(pickerRenders.n).toBe(before);
  });

  it('re-renders once when an account actually changes', () => {
    const { rerender } = render(<Pane accounts={[A, B]} onSelect={() => {}} />);
    const before = pickerRenders.n;
    rerender(<Pane accounts={[A, account('b', 'Renamed')]} onSelect={() => {}} />);
    expect(pickerRenders.n).toBe(before + 1);
  });

  it('stable handlers call the latest onSelection with the current data', () => {
    const first = vi.fn(), second = vi.fn();
    const seen: { onChange?: (v: AgentSelection) => void; onAgentChange?: (id: string, m: string) => void } = {};
    function Probe({ accounts, onSelect }: { accounts: Account[]; onSelect: (v: AgentSelection) => void }) {
      const p = useAgentPickerProps(accounts, onSelect); seen.onChange = p.onChange; seen.onAgentChange = p.onAgentChange; return null;
    }
    const { rerender } = render(<Probe accounts={[A]} onSelect={first} />);
    const [change, agent] = [seen.onChange, seen.onAgentChange];
    rerender(<Probe accounts={[A, B]} onSelect={second} />);
    expect(seen.onChange).toBe(change); expect(seen.onAgentChange).toBe(agent);
    agent!('b', 'm1'); change!({ ...selection, model: 'm2' });
    expect(second).toHaveBeenNthCalledWith(1, { agent: 'b', model: 'm1', effort: 'default' });
    expect(second).toHaveBeenNthCalledWith(2, { ...selection, model: 'm2' });
    expect(first).not.toHaveBeenCalled();
  });
});
