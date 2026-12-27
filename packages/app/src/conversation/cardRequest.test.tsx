// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { Message } from '../desktop/types';
import { requestLine, withCardRequest } from './cardRequest';
import { ThreadTranscript } from './ThreadTranscript';

afterEach(cleanup);
const card = 'Fixed.\n\n---\n\n**STATUS: DONE**\n\n**RESULT:** The footer is fixed.';
const msg = (id: string, role: string, text: string) => ({ id, role, text }) as Message;

describe('the request on a finished thread card', () => {
  it('goes above the status and leaves the rest of the card alone', () => {
    expect(withCardRequest(card, 'Fix the footer.')).toBe('Fixed.\n\n---\n\n**REQUEST:** Fix the footer.\n\n**STATUS: DONE**\n\n**RESULT:** The footer is fixed.');
    expect(withCardRequest('Fixed.\n**STATUS: DONE**', 'Fix *it* <now>')).toBe('Fixed.\n\n**REQUEST:** Fix \\*it\\* \\<now\\>\n\n**STATUS: DONE**');
  });
  it('never doubles a request the agent wrote, and ignores text without a card', () => {
    for (const text of [card.replace('**STATUS', '**REQUEST:** Footer\n\n**STATUS'), '**STATUS: DONE**\n\n**ASK**\n- Footer\n\n**PROOF**\n- ok', 'STATUS is fine', '```\n**STATUS: DONE**\n```']) expect(withCardRequest(text, 'Fix it')).toBe(text);
    expect(withCardRequest(card, null)).toBe(card);
  });
  it('reads the real request out of a restart message and skips messages that ask nothing', () => {
    expect(requestLine('Freddai restarted while these background sub-agents were running; they were stopped before finishing:\n- Build (bash)\nInspect each. Then continue with the request below.\n\nStop the iPhone 16.')).toBe('Stop the iPhone 16.');
    for (const text of ['continue', 'Continue where you left off.', 'Heartbeat (scheduled check-in, not a user message). Review.']) expect(requestLine(text)).toBeNull();
    expect(requestLine('word '.repeat(100))!.length).toBeLessThanOrEqual(180);
  });
  it('uses the request the host sends when the user message is not loaded', () => {
    const view = render(<ThreadTranscript threadId="t" messages={[msg('a0', 'assistant', 'Working'), { ...msg('a1', 'assistant', card), request: 'Fix the footer' }]} />);
    expect(view.container.textContent).toMatch(/REQUEST:\s*Fix the footer\s*STATUS: DONE/);
  });
  it('shows each turn its own request in a thread, and none in Master Chief', () => {
    const messages = [msg('u1', 'user', 'Fix the footer'), msg('a1', 'assistant', card), msg('u2', 'user', 'Now the header'), msg('u3', 'user', 'continue'), msg('a2', 'assistant', card)];
    const thread = render(<ThreadTranscript threadId="t" messages={messages} />);
    expect([...thread.container.querySelectorAll('[data-role="assistant"]')].map(e => /REQUEST:\s*(.*?)\s*STATUS: DONE/s.exec(e.textContent!)?.[1])).toEqual(['Fix the footer', 'Now the header']);
    cleanup();
    expect(render(<ThreadTranscript masterChief threadId="c" messages={messages} />).container.textContent).not.toContain('REQUEST');
  });
});
