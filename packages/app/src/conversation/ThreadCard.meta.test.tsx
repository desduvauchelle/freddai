import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ThreadCard } from './ThreadCard';
import { ThreadLinksContext, type ThreadLinkInfo, type ThreadLinks } from './ThreadLinksContext';

afterEach(cleanup);

const links = (info: Partial<ThreadLinkInfo>): ThreadLinks => ({
  openThread: () => {},
  threadInfo: () => ({ title: 'SEO audit', status: 'running', ...info }),
});
const card = (info: Partial<ThreadLinkInfo>) => render(<ThreadLinksContext.Provider value={links(info)}><ThreadCard threadId="t1" label="Project task" showModel /></ThreadLinksContext.Provider>);

describe('Project task card meta line', () => {
  it('renders the project through ProjectPill and the assistant in the composer pill styling, in one row', () => {
    const { container } = card({ projectName: 'recursive-engine', projectColor: '#336699', model: 'Claude · RS Luc · Smart', modelParts: { assistant: 'Claude · RS Luc', level: 'Smart', color: '#b59ae9' } });
    const row = screen.getByTestId('thread-card-meta-row');
    const pill = row.querySelector('.project-pill');
    expect(pill?.textContent).toBe('recursive-engine');
    expect((pill?.querySelector('.project-pill-dot') as HTMLElement).style.background).toBe('rgb(51, 102, 153)');
    const who = row.querySelector('.composer-agent-trigger-label > strong') as HTMLElement;
    expect(who.textContent).toBe('Claude · RS Luc');
    expect(who.style.color).toBe('rgb(181, 154, 233)');
    expect(row.querySelector('.composer-agent-trigger-level')?.textContent).toBe('· Smart');
    expect(screen.getByTestId('thread-card-model').textContent).toBe('Claude · RS Luc · Smart');
    expect(container.querySelectorAll('[data-testid="thread-card-meta-row"]').length).toBe(1);
    expect(row.children[0].contains(pill!)).toBe(true);
  });
  it('falls back to plain text when colours are unknown', () => {
    card({ projectName: 'recursive-engine', model: 'Claude · RS Luc · Smart' });
    const row = screen.getByTestId('thread-card-meta-row');
    expect(row.querySelector('.project-pill')).toBeNull();
    expect(row.textContent).toBe('recursive-engineClaude · RS Luc · Smart');
  });
  it('says the model is unavailable when unknown, and omits the project when there is none', () => {
    card({});
    expect(screen.getByTestId('thread-card-model').textContent).toBe('Model not recorded');
    expect(screen.getByTestId('thread-card-model').getAttribute('data-model-known')).toBe('false');
    expect(document.querySelector('.project-pill')).toBeNull();
  });
});
