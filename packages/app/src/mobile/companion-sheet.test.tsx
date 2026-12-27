// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@freddai/ui/components/dialog';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@freddai/ui/components/sheet';
import { getOpenModalCount } from '@freddai/ui/lib/modal-registry';
import { CompanionSheet, SHEET_GHOST } from './CompanionSheet';
import { createWebOverlayController, WEB_OVERLAY_CLASS } from './use-web-overlay';

const root = document.documentElement;
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 300)); });
let dispose = () => {};
let native: (reason: string) => void = () => {};
let setOverlay = vi.fn();
const start = (sheets = true) => {
  dispose = createWebOverlayController({ setOverlay, sheets, onNativeClosed: handler => { native = handler; return () => {}; } });
};
beforeEach(() => { setOverlay = vi.fn().mockResolvedValue(undefined); });
afterEach(async () => { cleanup(); await settle(); dispose(); dispose = () => {}; vi.restoreAllMocks(); expect(getOpenModalCount()).toBe(0); });

const x = () => screen.queryByRole('button', { name: 'Close' });
let setSettings: (open: boolean) => void, setAdd: (open: boolean) => void, setDialog: (open: boolean) => void, setPicker: (open: boolean) => void;
function Harness({ locked = false }: { locked?: boolean }) {
  const [settings, a] = useState(false), [add, b] = useState(false), [dialog, c] = useState(false), [picker, d] = useState(false);
  setSettings = a; setAdd = b; setDialog = c; setPicker = d;
  return <>
    <CompanionSheet open={settings} onOpenChange={a} locked={locked} title="Settings" description="d">settings body</CompanionSheet>
    <CompanionSheet open={add} onOpenChange={b} title="Add project" description="d">add body</CompanionSheet>
    <Dialog open={dialog} onOpenChange={c}><DialogContent><DialogTitle>Accounts</DialogTitle><DialogDescription>d</DialogDescription></DialogContent></Dialog>
    <Sheet open={picker} onOpenChange={d}><SheetContent side="bottom" showCloseButton={false}><SheetTitle>Picker</SheetTitle><SheetDescription>d</SheetDescription></SheetContent></Sheet>
  </>;
}
const sheetCall = (locked: boolean) => [true, { sheet: true, locked }];

it('keeps the close button where there is no iOS sheet (browser, desktop)', async () => {
  render(<Harness />);
  act(() => setSettings(true));
  expect(screen.getByRole('dialog').dataset.sheetRole).toBe('web');
  fireEvent.click(x()!);
  expect(screen.queryByText('settings body')).toBeNull();
  cleanup();
  start(false); // a shell without sheets (Android) lifts it as before
  render(<Harness />);
  act(() => setSettings(true));
  await settle();
  expect(setOverlay.mock.calls).toEqual([[true]]);
  expect(x()).not.toBeNull();
});

it('is hosted in an iOS sheet without an X; swiping it away closes it', async () => {
  start(); render(<Harness />);
  act(() => setSettings(true));
  expect(x()).toBeNull();
  await settle();
  expect(setOverlay.mock.calls).toEqual([sheetCall(false), sheetCall(false)]); // present hidden, then show
  expect(root.dataset.nativeSheet).toBe('open');
  expect(root.classList.contains(WEB_OVERLAY_CLASS)).toBe(true);
  setOverlay.mockClear();
  act(() => native('swipe'));
  await settle();
  expect(screen.queryByText('settings body')).toBeNull();
  expect(setOverlay.mock.calls).toEqual([[false]]); // only "the page has drawn itself": UIKit already dismissed the sheet
  expect(root.dataset.nativeSheet).toBeUndefined();
  expect(root.classList.contains(WEB_OVERLAY_CLASS)).toBe(false);
  // and it opens again
  setOverlay.mockClear();
  act(() => setSettings(true));
  await settle();
  expect(setOverlay.mock.calls).toEqual([sheetCall(false), sheetCall(false)]);
});

it('slides away before the page is shown again when the app closes it', async () => {
  start(); render(<Harness />);
  act(() => setSettings(true));
  await settle();
  setOverlay.mockClear();
  let slid = () => {};
  setOverlay.mockImplementationOnce(() => new Promise<void>(r => { slid = r; }));
  act(() => setSettings(false));
  await settle();
  expect(root.dataset.nativeSheet).toBe('closing');
  expect(root.classList.contains(WEB_OVERLAY_CLASS)).toBe(true);
  slid();
  await settle();
  expect(setOverlay.mock.calls).toEqual([[false], [false]]);
  expect(root.classList.contains(WEB_OVERLAY_CLASS)).toBe(false);
});

it('a swipe with Add project on top returns to Settings, and only the next one closes Settings', async () => {
  start(); render(<Harness />);
  act(() => setSettings(true));
  await settle();
  act(() => setAdd(true));
  await settle();
  expect(x()).toBeNull();
  expect(setOverlay.mock.lastCall).toEqual(sheetCall(true));
  act(() => native('swipe-attempt'));
  await settle();
  expect(screen.queryByText('add body')).toBeNull();
  expect(screen.queryByText('settings body')).not.toBeNull();
  expect(setOverlay.mock.lastCall).toEqual(sheetCall(false));
});

it('a swipe closes a plain web sheet on top, but not a dialog (it has its own buttons) or a busy sheet', async () => {
  start(); const view = render(<Harness />);
  act(() => setSettings(true));
  act(() => setPicker(true));
  await settle();
  act(() => native('swipe-attempt'));
  await settle();
  expect(screen.queryByText('Picker')).toBeNull();
  act(() => setDialog(true));
  await settle();
  act(() => native('swipe-attempt'));
  await settle();
  expect(screen.queryByText('Accounts')).not.toBeNull();
  act(() => setDialog(false));
  view.rerender(<Harness locked />);
  await settle();
  expect(setOverlay.mock.lastCall).toEqual(sheetCall(true));
  act(() => native('swipe-attempt'));
  await settle();
  expect(screen.queryByText('settings body')).not.toBeNull();
});

it('moves to the full-screen layer when the sheet is replaced by a dialog', async () => {
  start(); render(<Harness />);
  act(() => setSettings(true));
  await settle();
  setOverlay.mockClear();
  act(() => { setSettings(false); setDialog(true); });
  await settle();
  await settle();
  expect(setOverlay.mock.calls).toEqual([[false], [false], [true]]);
  expect(screen.queryByText('Accounts')).not.toBeNull();
});

it.each(['fails', 'lets go'])('shows the X again when native %s', async how => {
  vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (how === 'fails') setOverlay.mockRejectedValueOnce(new Error('no sheet'));
  start(); render(<Harness />);
  act(() => setSettings(true));
  await settle();
  if (how === 'lets go') { act(() => native('restoreShell')); await settle(); }
  expect(x()).not.toBeNull();
  expect(root.classList.contains(WEB_OVERLAY_CLASS)).toBe(false);
  fireEvent.click(x()!);
  await settle();
  setOverlay.mockClear();
  act(() => setSettings(true)); // the next opening is hosted again
  await settle();
  expect(setOverlay.mock.calls[0]).toEqual(sheetCall(false));
  expect(x()).toBeNull();
});

it('leaves a picture behind while the iOS sheet slides away when its owner unmounts it outright', async () => {
  start();
  const view = render(<CompanionSheet open onOpenChange={() => {}} title="Note" description="d">note body</CompanionSheet>);
  await settle();
  let slid = () => {};
  setOverlay.mockImplementationOnce(() => new Promise<void>(r => { slid = r; }));
  view.rerender(<></>);
  await settle();
  expect(document.querySelector(`.${SHEET_GHOST}`)?.textContent).toContain('note body');
  slid();
  await settle();
  expect(document.querySelector(`.${SHEET_GHOST}`)).toBeNull();
});
