// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { UserMessage, DispatchCaption } from './UserMessage';
import { MessageAttachmentsProvider } from './messageAttachments';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('expands an overflowing preview and collapses it without changing its text', () => {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(132);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(110);
  const text = 'One\nTwo\nThree\nFour\nFive\n**Six**';
  render(<UserMessage text={text} />);
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  expect(screen.getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Six').tagName).toBe('STRONG');
  fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
  expect(screen.getByRole('button', { name: 'Show more' }).getAttribute('aria-expanded')).toBe('false');
  expect(document.querySelector('.user-message-preview')?.textContent).toBe(text);
});

it('does not offer expansion when five lines fit', () => {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(110);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(110);
  render(<UserMessage text={'One\nTwo\nThree\nFour\nFive'} />);
  expect(screen.queryByRole('button')).toBeNull();
});

it('shows attachment references as thumbnails, not raw markdown, when collapsed and expanded', () => {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(132);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(110);
  const file = { id: 'att-1', name: '01.png', bytes: 1, mime: 'image/png', sha256: 'h' };
  render(<MessageAttachmentsProvider messageId="m1" attachments={[file]} render={(f, alt) => <img data-attachment-id={f.id} alt={alt} src="x" />}><UserMessage text={'Bug\n![item 4](attachment:01.png)'} /></MessageAttachmentsProvider>);
  expect(document.querySelector('.user-message-preview')?.textContent).not.toContain('attachment:');
  expect(screen.getByAltText('item 4').getAttribute('data-attachment-id')).toBe('att-1');
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  expect(document.body.textContent).not.toContain('![item 4]');
  expect(screen.getAllByAltText('item 4').length).toBeGreaterThan(0);
});

it('flags a missing attachment in the collapsed view', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<UserMessage text="![item 4](attachment:01.png)" />);
  expect(screen.getByRole('alert').textContent).toBe('Missing attachment: 01.png');
});

it('captions a steered or interrupting message with its reason', () => {
  render(<><DispatchCaption dispatch={{ choice: 'steer', reason: 'Refines the current task' }} /><DispatchCaption dispatch={{ choice: 'interrupt' }} /></>);
  expect(screen.getByText('Steered into current task · Refines the current task')).toBeTruthy();
  expect(screen.getByText('Interrupted previous task')).toBeTruthy();
});
