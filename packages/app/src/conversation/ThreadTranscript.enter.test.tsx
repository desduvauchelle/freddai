// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ThreadTranscript } from './ThreadTranscript';

afterEach(cleanup);
const msg = (id: string, role = 'assistant', text = id) => ({ id, role, text });
const entering = (c: HTMLElement) => [...c.querySelectorAll('[data-message-id].transcript-enter')].map(e => e.getAttribute('data-message-id'));

describe('ThreadTranscript enter animation', () => {
  it('eases in a live arrival and keeps the class through the next streamed token', () => {
    const base = [msg('a', 'user'), msg('b')];
    const view = render(<ThreadTranscript messages={base} />);
    expect(entering(view.container)).toEqual([]);
    view.rerender(<ThreadTranscript messages={[...base, msg('c', 'assistant', 'Hel')]} />);
    expect(entering(view.container)).toEqual(['c']);
    view.rerender(<ThreadTranscript messages={[...base, msg('c', 'assistant', 'Hello wor')]} />);
    expect(entering(view.container)).toEqual(['c']);
    view.rerender(<ThreadTranscript messages={[...base, msg('c', 'assistant', 'Hello world')]} />);
    expect(entering(view.container)).toEqual(['c']);
  });
  it('never animates hydration, a prepended history page or a cache-to-live swap with a shared first id', () => {
    const base = [msg('m5', 'user'), msg('m6')];
    const view = render(<ThreadTranscript live={false} messages={base} />);
    expect(entering(view.container)).toEqual([]);
    view.rerender(<ThreadTranscript live messages={[...base, msg('m7', 'user'), msg('m8')]} />);
    expect(entering(view.container)).toEqual([]);
    view.rerender(<ThreadTranscript live messages={[msg('m3'), msg('m4', 'user'), ...base, msg('m7', 'user'), msg('m8')]} />);
    expect(entering(view.container)).toEqual([]);
  });
  it('does not animate the host echo of a bubble that already eased in as pending', () => {
    const base = [msg('a', 'user'), msg('b')];
    const view = render(<ThreadTranscript messages={base} />);
    view.rerender(<ThreadTranscript messages={base} pending={[{ id: 'p1', text: 'hi there' }]} />);
    expect(view.container.querySelector('[data-message-id="p1"]')?.className).toContain('transcript-enter');
    view.rerender(<ThreadTranscript messages={[...base, msg('c', 'user', 'hi there')]} />);
    expect(entering(view.container)).toEqual([]);
  });
  it('does not animate the echo when it lands a commit after the pending bubble left', () => {
    const base = [msg('a', 'user'), msg('b')];
    const view = render(<ThreadTranscript messages={base} />);
    view.rerender(<ThreadTranscript messages={base} pending={[{ id: 'p1', text: 'hi there' }]} />);
    view.rerender(<ThreadTranscript messages={base} />);
    view.rerender(<ThreadTranscript messages={[...base, msg('c', 'user', 'hi there')]} />);
    expect(entering(view.container)).toEqual([]);
  });
});
