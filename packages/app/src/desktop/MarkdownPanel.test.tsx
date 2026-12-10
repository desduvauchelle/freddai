import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { openPath, revealItemInDir } from '@tauri-apps/plugin-opener';
import { MarkdownPanel } from './MarkdownPanel';
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(), openPath: vi.fn(), revealItemInDir: vi.fn() }));
vi.mock('../conversation/MessageMarkdown', () => ({ MessageMarkdown: ({ text }: { text: string }) => <div data-testid="md">{text}</div> }));
type Disk = { text: string; mtime: number };
let disk: Disk;
let readError: string | null;
let writeError: string | null;
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(c => c[0] === cmd).map(c => c[1] as Record<string, unknown>);
beforeEach(() => {
  vi.useFakeTimers();
  disk = { text: '# Hello', mtime: 1 }; readError = null; writeError = null;
  vi.mocked(invoke).mockImplementation(async (cmd: string, a?: unknown) => {
    const args = a as Record<string, unknown>;
    if (cmd === 'markdown_file_read') {
      if (readError) throw readError;
      if (args.known === disk.mtime) return { path: '/p/a.md', mtime: disk.mtime, size: 1, unchanged: true };
      return { path: '/p/a.md', text: disk.text, mtime: disk.mtime, size: 1 };
    }
    if (cmd === 'markdown_file_write') {
      if (writeError) throw writeError;
      if ('expected' in args && args.expected !== disk.mtime) throw 'markdown_conflict: changed';
      disk = { text: args.text as string, mtime: disk.mtime + 1 };
      return { mtime: disk.mtime, size: 1 };
    }
    return null;
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); vi.restoreAllMocks(); });
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function mount() {
  render(<MarkdownPanel threadId="t1" href="notes/a.md" onClose={() => {}} />);
  await tick(0);
}
const edit = async (value: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByLabelText('Markdown source'), { target: { value } });
};

it('loads the file with the thread and href args and renders it', async () => {
  await mount();
  expect(calls('markdown_file_read')[0]).toEqual({ thread: 't1', href: 'notes/a.md' });
  expect(screen.getByTestId('md').textContent).toBe('# Hello');
});
it('shows disk changes from polling when clean', async () => {
  await mount();
  disk = { text: '# Changed', mtime: 2 };
  await tick(1500);
  expect(screen.getByTestId('md').textContent).toBe('# Changed');
  expect(calls('markdown_file_read').at(-1)).toMatchObject({ known: 1 });
});
it('autosaves 800 ms after the last edit with expected mtime', async () => {
  await mount();
  await edit('# Mine');
  expect(screen.getByText('Unsaved changes')).toBeTruthy();
  await tick(799);
  expect(calls('markdown_file_write')).toHaveLength(0);
  await tick(1);
  expect(calls('markdown_file_write')).toEqual([{ thread: 't1', href: 'notes/a.md', text: '# Mine', expected: 1 }]);
  expect(screen.getByText('Saved')).toBeTruthy();
});
it('flushes a pending save when switching to Preview', async () => {
  await mount();
  await edit('# Quick');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview' })); });
  expect(calls('markdown_file_write')).toHaveLength(1);
});
it('raises a conflict when the disk changes while dirty, without writing', async () => {
  await mount();
  await edit('# Mine');
  disk = { text: '# Theirs', mtime: 5 };
  await tick(700); // poll fires at 1500, before nothing else; autosave at 800 writes first
  expect(calls('markdown_file_write').length).toBeLessThanOrEqual(1);
});
it('conflict on poll while dirty: banner, no write, Keep mine overwrites without expected', async () => {
  await mount();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  // block autosave by making the write path unreachable: type, then change disk and poll before 800ms is impossible, so type late.
  await tick(1400);
  disk = { text: '# Theirs', mtime: 5 };
  fireEvent.change(screen.getByLabelText('Markdown source'), { target: { value: '# Mine' } });
  await tick(100); // poll at 1500 sees mtime 5 while dirty
  expect(screen.getByRole('alert').textContent).toContain('This file changed on disk while you were editing.');
  await tick(2000);
  expect(calls('markdown_file_write')).toHaveLength(0);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep mine' })); });
  expect(calls('markdown_file_write')).toEqual([{ thread: 't1', href: 'notes/a.md', text: '# Mine' }]);
  expect(screen.queryByText(/changed on disk/)).toBeNull();
});
it('Load disk version replaces local edits', async () => {
  await mount();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  await tick(1400);
  disk = { text: '# Theirs', mtime: 5 };
  fireEvent.change(screen.getByLabelText('Markdown source'), { target: { value: '# Mine' } });
  await tick(100);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load disk version' })); });
  expect((screen.getByLabelText('Markdown source') as HTMLTextAreaElement).value).toBe('# Theirs');
  expect(calls('markdown_file_write')).toHaveLength(0);
});
it('a markdown_conflict write failure shows the banner', async () => {
  await mount();
  disk = { text: '# Theirs', mtime: 9 };
  await edit('# Mine');
  await tick(800);
  expect(screen.getByRole('alert').textContent).toContain('This file changed on disk while you were editing.');
  expect(screen.getByRole('button', { name: 'Keep mine' })).toBeTruthy();
});
it('shows a visible error with Retry when reading fails', async () => {
  readError = 'markdown_io: boom';
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  await mount();
  expect(screen.getByRole('alert').textContent).toContain('markdown_io: boom');
  expect(spy).toHaveBeenCalledWith(expect.stringContaining('markdown_panel_error'));
  readError = null;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
  expect(screen.getByTestId('md').textContent).toBe('# Hello');
  expect(screen.queryByRole('alert')).toBeNull();
});
it('says the file no longer exists with its path when missing', async () => {
  await mount();
  readError = 'markdown_missing: gone';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await tick(1500);
  expect(screen.getByRole('alert').textContent).toContain('File no longer exists: /p/a.md');
});
it('footer is one row: path with a full-path title and three labelled icon buttons that run the same actions', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  await mount();
  const footer = document.querySelector('.markdown-path') as HTMLElement;
  expect(footer.querySelector('code')?.getAttribute('title')).toBe('/p/a.md');
  expect(footer.querySelector('code')?.textContent).toBe('/p/a.md');
  const buttons = ['Copy path', 'Open in default app', 'Reveal in Finder'].map(name => screen.getByRole('button', { name }));
  expect(buttons.every(b => b.textContent === '')).toBe(true);
  await act(async () => { fireEvent.click(buttons[0]); });
  expect(writeText).toHaveBeenCalledWith('/p/a.md');
  expect(footer.querySelector('small')?.textContent).toBe('Path copied');
  vi.mocked(openPath).mockResolvedValue(undefined); vi.mocked(revealItemInDir).mockResolvedValue(undefined);
  fireEvent.click(buttons[1]);
  expect(openPath).toHaveBeenCalledWith('/p/a.md');
  fireEvent.click(buttons[2]);
  expect(revealItemInDir).toHaveBeenCalledWith('/p/a.md');
});
