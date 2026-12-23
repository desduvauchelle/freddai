// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ThreadTranscript } from '../conversation/ThreadTranscript';
import type { CompanionThread } from './companion';
import type { Outgoing } from './outbox';
import { deriveThreadTask, outgoingPreview } from './thread-conversation-logic';

afterEach(cleanup);

it('keeps a completed reply steady when a call turn appears and syncs', () => {
  const completed = { id: 'completed', role: 'assistant', text: 'The draft is ready to review.' };
  const thread: CompanionThread = {
    id: 'chief', project: 'commander', title: 'Master Chief', status: 'done', updated: 1,
    messages: [completed], canReply: true, queued: 0, error: null,
  };
  const outgoing: Outgoing = {
    id: 'local', thread: thread.id, project: thread.project, prompt: 'Send me the summary.',
    startsTurn: true, ordinal: 1, acknowledged: false, attachments: [],
  };
  const transcript = (snapshot: CompanionThread, outbox: Outgoing[] = []) => {
    const { task, pendingMessages } = deriveThreadTask([snapshot], outbox, thread.id);
    return <ThreadTranscript density="compact" messages={task!.messages}
      active={['starting', 'running', 'waiting'].includes(task!.status)}
      pending={outgoingPreview(pendingMessages, task, true)} />;
  };
  const { container, rerender } = render(transcript(thread));
  const row = (id: string) => container.querySelector(`[data-message-id="${id}"]`)!;
  const old = row(completed.id);
  const text = old.querySelector('.message-markdown p');
  const expectSteady = () => {
    expect(row(completed.id)).toBe(old);
    expect(old.classList.contains('transcript-enter')).toBe(false);
    expect(old.querySelector('[data-sd-animate]')).toBeNull();
    expect(old.querySelector('.message-markdown p')).toBe(text);
  };

  expectSteady();
  rerender(transcript(thread, [outgoing]));
  expect(row(outgoing.id).classList.contains('transcript-enter')).toBe(true);
  expectSteady();

  const user = { id: 'synced', role: 'user', text: outgoing.prompt };
  const running = { ...thread, status: 'running', messages: [completed, user] };
  rerender(transcript(running, [outgoing]));
  expect(row(outgoing.id)).toBeNull();
  expect(row(user.id).classList.contains('transcript-enter')).toBe(false);
  expectSteady();

  const reply = { id: 'new-reply', role: 'assistant', text: 'Here are the main changes.' };
  rerender(transcript({ ...running, messages: [...running.messages, reply] }));
  expect(row(reply.id).classList.contains('transcript-enter')).toBe(true);
  expect(row(reply.id).querySelector('[data-sd-animate]')).not.toBeNull();
  expectSteady();
});
