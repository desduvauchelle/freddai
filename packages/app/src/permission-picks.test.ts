import { expect, it } from 'vitest';
import { addPick, deliverPick, fullAccessOnHold, hostPermission, replyPermission, settlePicks, shownPermission, PICK_GRACE_MS } from './permission-picks';

const ask = { permission_mode: 'ask' as const }, full = { permission_mode: 'bypass' as const }, held = { permission_mode: 'ask' as const, full_access_held: true };

it('reads the host: a held Full access is still the choice, shown as on hold', () => {
  expect(hostPermission(undefined)).toBe('ask');
  expect(hostPermission(full)).toBe('bypass');
  expect(hostPermission(held)).toBe('bypass');
  expect(fullAccessOnHold(undefined, held)).toBe(true);
  expect(fullAccessOnHold(undefined, full)).toBe(false);
  expect(fullAccessOnHold({ mode: 'ask', was: '' }, held)).toBe(false);
});

it('never echoes: with no pick a reply carries no mode, whatever the composer shows', () => {
  for (const host of [ask, full, held, undefined]) expect(replyPermission(undefined)).toBeUndefined(), expect(shownPermission(undefined, host)).toBe(hostPermission(host));
});

it('a pick shows at once, rides on a reply only until the Mac has it, and yields to the host snapshot', () => {
  let picks = addPick({}, 't', 'bypass', ask);
  expect(shownPermission(picks.t, ask)).toBe('bypass');
  expect(replyPermission(picks.t)).toBe('bypass');
  // The Mac refused or has not answered: the pick stays, also across snapshots that did not move.
  expect(settlePicks(picks, () => ask, 1)).toBe(picks);
  // Stored on the Mac: no longer sent with replies, still shown until the snapshot catches up.
  picks = deliverPick(picks, 't', 1000, 'bypass');
  expect(replyPermission(picks.t)).toBeUndefined();
  expect(shownPermission(picks.t, ask)).toBe('bypass');
  expect(settlePicks(picks, () => ask, 1001)).toBe(picks);
  expect(settlePicks(picks, () => full, 1001)).toEqual({});
  expect(settlePicks(picks, () => held, 1001)).toEqual({});
  // A snapshot that never catches up cannot leave a stale pick on screen.
  expect(settlePicks(picks, () => ask, 1000 + PICK_GRACE_MS)).toEqual({});
});

it('another device changing the mode wins over an older pick here, in both directions', () => {
  const toAsk = addPick({}, 't', 'ask', full);
  expect(settlePicks(toAsk, () => ask, 1)).toEqual({});
  const stale = deliverPick(addPick({}, 't', 'ask', ask), 't', 5);
  expect(settlePicks(stale, () => full, 6)).toEqual({});
  expect(shownPermission(undefined, full)).toBe('bypass');
  // A different pick is not marked delivered by an older acknowledgement.
  const repicked = addPick(addPick({}, 't', 'bypass', ask), 't', 'ask', ask);
  expect(deliverPick(repicked, 't', 9, 'bypass')).toBe(repicked);
  // A thread whose snapshot is not loaded keeps its pick.
  expect(settlePicks(repicked, () => undefined, 9)).toBe(repicked);
});
