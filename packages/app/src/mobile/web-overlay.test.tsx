// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@freddai/ui/components/dialog';
import { Sheet, SheetContent, SheetTitle, SheetDescription } from '@freddai/ui/components/sheet';
import { getOpenModalCount, registerOpenModal } from '@freddai/ui/lib/modal-registry';
import { createWebOverlayController, WEB_OVERLAY_CLASS } from './use-web-overlay';

afterEach(() => { cleanup(); document.documentElement.classList.remove(WEB_OVERLAY_CLASS); vi.restoreAllMocks(); });
const tick = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

it('registry counts Sheet/Dialog content mount and unmount, nested = 2', () => {
  expect(getOpenModalCount()).toBe(0);
  const ui = (dialog: boolean, sheet: boolean) => <>
    <Dialog open={dialog}><DialogContent><DialogTitle>d</DialogTitle><DialogDescription>d</DialogDescription></DialogContent></Dialog>
    <Sheet open={sheet}><SheetContent><SheetTitle>s</SheetTitle><SheetDescription>s</SheetDescription></SheetContent></Sheet>
  </>;
  const view = render(ui(false, false));
  expect(getOpenModalCount()).toBe(0);
  view.rerender(ui(true, false));
  expect(getOpenModalCount()).toBe(1);
  view.rerender(ui(true, true));
  expect(getOpenModalCount()).toBe(2);
  view.rerender(ui(false, false));
  expect(getOpenModalCount()).toBe(0);
  expect(screen.queryByText('d')).toBeNull();
});

it('serializes rapid open/close/open and ends lifted with the class present', async () => {
  const calls: boolean[] = [];
  const gates: Array<() => void> = [];
  const setOverlay = vi.fn((open: boolean) => { calls.push(open); return new Promise<void>(r => gates.push(r)); });
  const dispose = createWebOverlayController({ setOverlay });
  const release = async () => { gates.shift()?.(); await tick(); };
  const a = registerOpenModal();
  await tick();
  a(); // closes before the first lift finished
  const b = registerOpenModal(); // reopens
  await release(); // lift #1 done
  await release(); await release(); await release();
  expect(calls[calls.length - 1]).toBe(true);
  expect(calls.length).toBeLessThanOrEqual(3);
  // never two in flight at once
  expect(gates.length).toBe(0);
  expect(document.documentElement.classList.contains(WEB_OVERLAY_CLASS)).toBe(true);
  b();
  await tick();
  expect(document.documentElement.classList.contains(WEB_OVERLAY_CLASS)).toBe(false);
  await release();
  expect(calls[calls.length - 1]).toBe(false);
  dispose();
});

it('logs [web-overlay] failed and keeps working un-lifted when native rejects', async () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const boom = new Error('native down');
  const dispose = createWebOverlayController({ setOverlay: vi.fn().mockRejectedValue(boom) });
  const close = registerOpenModal();
  await tick();
  expect(err).toHaveBeenCalledWith('[web-overlay] failed', boom);
  expect(document.documentElement.classList.contains(WEB_OVERLAY_CLASS)).toBe(false);
  expect(getOpenModalCount()).toBe(1);
  close();
  await tick();
  dispose();
});

it('native closing the overlay removes the class, does not re-lift, and lifts again on the next open', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const setOverlay = vi.fn().mockResolvedValue(undefined);
  let fire: (reason: string) => void = () => {};
  const dispose = createWebOverlayController({ setOverlay, onNativeClosed: h => { fire = h; return () => {}; } });
  const close1 = registerOpenModal();
  await tick();
  expect(setOverlay.mock.calls).toEqual([[true]]);
  expect(document.documentElement.classList.contains(WEB_OVERLAY_CLASS)).toBe(true);
  fire('expandThread');
  await tick();
  expect(warn).toHaveBeenCalledWith('[web-overlay] closed by native', 'expandThread');
  expect(document.documentElement.classList.contains(WEB_OVERLAY_CLASS)).toBe(false);
  expect(setOverlay.mock.calls).toEqual([[true]]); // no re-lift while the modal is still open
  close1();
  await tick();
  expect(setOverlay.mock.calls).toEqual([[true]]); // nothing left to undo natively
  const close2 = registerOpenModal();
  await tick();
  expect(setOverlay.mock.calls).toEqual([[true], [true]]);
  expect(document.documentElement.classList.contains(WEB_OVERLAY_CLASS)).toBe(true);
  close2();
  await tick();
  dispose();
});
