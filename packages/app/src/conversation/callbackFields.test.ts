import { describe, expect, it } from 'vitest';
import { clipSentence, extractCardFields, plainChiefReply, hidePartialLabel, shortRequest, splitImages } from './callbackFields';

describe('extractCardFields', () => {
  it('reads the new one-line format and leaves the debrief as rest', () => {
    const f = extractCardFields(['**REQUEST:** Add a regenerate fail-safe to the summary card.', '', 'I added a retry button and tested it.', 'It also logs failures.', '',
      '**PROOF:** Checked on phone', '![shot](/tmp/a.png)', '', '**DECIDE:** Ship it today?'].join('\n'));
    expect(f).toMatchObject({ request: 'Add a regenerate fail-safe to the summary card.', proof: 'Checked on phone', proofImages: ['![shot](/tmp/a.png)'], decide: 'Ship it today?', youCheck: null, status: null, found: true });
    expect(f.rest).toBe('I added a retry button and tested it.\nIt also logs failures.');
  });
  it('reads YOU CHECK and a one-line field ending at its paragraph', () => {
    const f = extractCardFields('Done.\n\n**YOU CHECK:** Open the app\non your phone.\n\nTrailing note.');
    expect(f.youCheck).toBe('Open the app on your phone.');
    expect(f.rest).toBe('Done.\n\nTrailing note.');
  });
  it('reads the legacy card with own-line labels, extracts NEXT and drops the leading rule', () => {
    const text = ['Intro line.', '', '---', '**STATUS: DONE**', '', '**ASK**', '- Compare three venue quotes → pick one', '', '**PROOF**', 'Venue B is cheapest.', '![Quote](https://x.org/t.png)', '',
      '**RESULT:** Venue B wins.', '', '**DECIDE**', 'Book it?', '', '**NEXT**', 'Send the deposit.'].join('\n');
    const f = extractCardFields(text);
    expect(f).toMatchObject({ status: 'DONE', request: 'Compare three venue quotes → pick one', proof: 'Venue B is cheapest.', proofImages: ['![Quote](https://x.org/t.png)'], result: 'Venue B wins.', decide: 'Book it?' });
    expect(f.rest).toBe('Intro line.');
    expect(f.next).toBe('Send the deposit.');
  });
  it('accepts `**STATUS:** DONE` and `**LABEL:**` on its own line', () => {
    const f = extractCardFields('**STATUS:** NEEDS YOUR CHECK\n**REQUEST:**\nMake it faster.\n**PROOF:**\nBenchmarks.');
    expect(f).toMatchObject({ status: 'NEEDS YOUR CHECK', request: 'Make it faster.', proof: 'Benchmarks.' });
    expect(f.rest).toBe('');
  });
  it('ignores fields inside fenced code', () => {
    const text = 'Example:\n\n```\n**PROOF:** not real\n**STATUS: DONE**\n```\n\nDone.';
    const f = extractCardFields(text);
    expect(f.found).toBe(false);
    expect(f.rest).toBe(text);
  });
  it('picks up image lines after a blank line following PROOF, but not other text', () => {
    const f = extractCardFields('**PROOF:** Screens\n\n![a](/a.png)\n![b](/b.png)\n\nMore prose.');
    expect(f.proofImages).toEqual(['![a](/a.png)', '![b](/b.png)']);
    expect(f.rest).toBe('More prose.');
  });
  it('returns the text untouched when there are no fields', () => {
    const text = 'Just a **bold** answer.\n\n- one\n- two';
    expect(extractCardFields(text)).toMatchObject({ found: false, rest: text, request: null, proof: null, decide: null });
  });
  it('first occurrence of a field wins', () => {
    expect(extractCardFields('**REQUEST:** One.\n\n**REQUEST:** Two.').request).toBe('One.');
  });
});

describe('splitImages / hidePartialLabel', () => {
  it('moves image-only lines out and keeps fenced ones', () => {
    expect(splitImages('Text\n\n![a](/a.png)\n\n```\n![x](/x.png)\n```')).toEqual({ images: ['![a](/a.png)'], text: 'Text\n\n```\n![x](/x.png)\n```' });
  });
  it('hides a half-streamed label on the last line only', () => {
    expect(hidePartialLabel('Debrief.\n\n**PRO')).toBe('Debrief.');
    expect(hidePartialLabel('Debrief.\n\n**')).toBe('Debrief.');
    expect(hidePartialLabel('Debrief.\n\n**PROOF:')).toBe('Debrief.');
    expect(hidePartialLabel('Debrief.\n\n**Bold start')).toBe('Debrief.\n\n**Bold start');
    expect(hidePartialLabel('**PROOF:** Done')).toBe('**PROOF:** Done');
  });
});

describe('clipSentence', () => {
  it('keeps one sentence', () => {
    expect(clipSentence('  Fix the card.   Then   also more. ')).toBe('Fix the card.');
    expect(clipSentence('Update to v1.2 today. Next')).toBe('Update to v1.2 today.');
  });
  it('clips long text at a word boundary with an ellipsis', () => {
    const out = clipSentence('Make the delegated work card follow the summary card format with a status request debrief proof and decision row everywhere');
    expect(out.length).toBeLessThanOrEqual(110);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toMatch(/\s…$/);
    expect(out).toBe('Make the delegated work card follow the summary card format with a status request debrief proof and decision…');
  });
});

describe('shortRequest', () => {
  const raw = 'Oh, could I please play your summary card? we need a fail safe in case the model never answers and the whole thing just spins forever...';
  const subject = 'Add a regenerate fail-safe for the player summary card';
  it('real example: the subject, never the raw dictated message', () => {
    expect(shortRequest({ subject, title: 'Oh, could I please play your summary card? we need a fail safe in case…', raw: [raw.slice(0, 120) + '…', raw] })).toBe(subject);
  });
  it('precedence: reply field > subject > title', () => {
    expect(shortRequest({ reply: 'Add the fail-safe.', subject, title: 'Title' })).toBe('Add the fail-safe.');
    expect(shortRequest({ subject, title: 'Title' })).toBe(subject);
    expect(shortRequest({ subject: '  ', title: 'Title' })).toBe('Title');
    expect(shortRequest({ reply: null, subject: null, title: 'Review b' })).toBe('Review b');
  });
  it('skips a candidate that is the raw message (equal, or starting with its first 60 chars) and uses the next', () => {
    expect(shortRequest({ reply: raw, subject, raw: [raw] })).toBe(subject);
    expect(shortRequest({ reply: raw.slice(0, 80), subject: undefined, title: 'Summary card', raw: [raw] })).toBe('Summary card');
    expect(shortRequest({ subject: raw, title: 'T', raw: [raw.slice(0, 60)] })).toBe('T');
  });
  it('rejects a truncated copy of the user words, keeps unrelated short titles', () => {
    const r = 'Oh, could I please play your summary card? we need a fail safe in case...';
    expect(shortRequest({ title: 'Oh, could I please play your summary…', raw: [r] })).toBeNull();
    expect(shortRequest({ title: 'Oh, could I please play your summary...', subject: 'Fail-safe', raw: [r] })).toBe('Fail-safe');
    expect(shortRequest({ title: 'Summary card fail-safe', raw: [r] })).toBe('Summary card fail-safe');
    expect(shortRequest({ title: 'Oh, could I', raw: [r] })).toBe('Oh, could I');
  });
  it('tidies an old to-do title: parenthetical asides (also an unclosed one) and clipping ellipses go', () => {
    const t = 'Bug in the Freddai iPhone app: the board "X Draft Desk" (board id board_334ca1dc9f02, Freddai link f...';
    expect(shortRequest({ subject: t })).toBe('Bug in the Freddai iPhone app: the board "X Draft Desk"');
    expect(shortRequest({ subject: 'Fix the (old) sync: (see notes) later…' })).toBe('Fix the sync: later');
    expect(shortRequest({ subject: 'Ship it:' })).toBe('Ship it');
  });
  it('clips to 90 characters at a word boundary', () => {
    const out = shortRequest({ subject: 'Make the delegated work card follow the summary card format with a status request debrief proof and decision row' })!;
    expect(out.length).toBeLessThanOrEqual(90);
    expect(out.endsWith('…')).toBe(true);
  });
  it('skips any request candidate that repeats the title', () => {
    expect(shortRequest({ title: 'Summary card', header: 'Summary card' })).toBeNull();
    expect(shortRequest({ title: 'Summary card', header: 'Other' })).toBe('Summary card');
    expect(shortRequest({ subject: 'Summary card', title: 'Summary card', header: 'Summary card' })).toBeNull();
    expect(shortRequest({ reply: 'Summary card', title: 'Summary card', header: 'Summary card' })).toBeNull();
  });
  it('is null when nothing is left, so no Request section is rendered', () => {
    expect(shortRequest({ title: raw, raw: [raw] })).toBeNull();
    expect(shortRequest({})).toBeNull();
    expect(shortRequest({ title: '', subject: ' ' })).toBeNull();
  });
  it('clips a long candidate to one short sentence', () => {
    const out = shortRequest({ subject: 'Fix it. Then do a lot of other things that nobody asked for at all, ever, in any case.' });
    expect(out).toBe('Fix it.');
  });
});

it('drops the word fragment a host clip leaves behind', () => {
  expect(shortRequest({ subject: 'Improve the Scout feature in the Freddai app so that every one of the failed bucket actions s...', title: 'Scout failed bucket actions' }))
    .toMatch(/^Improve the Scout feature .*[a-z]…$/);
  expect(shortRequest({ subject: 'Improve the Scout feature in the Freddai app so that every one of the failed bucket actions s...', title: 'x' })).not.toMatch(/ s…?$/);
});

describe('plainChiefReply', () => {
  const body = '<spoken>Sent.</spoken>\n\nSent to [Split screen](freddai://thread/8a643aa8).';
  it('drops the card of a finished reply', () => {
    for (const card of ['\n\n---\n\n**STATUS: DONE**\n\n**RESULT:** The update is queued.', '\n\n---\n\n**STATUS: DONE**\n**RESULT:** The update is queued.', '\n\n**STATUS:** DONE\n\n**RESULT:** The update is queued.'])
      expect(plainChiefReply(body + card)).toBe(body);
  });
  it('keeps what only the card says, without labels, the question last', () => {
    expect(plainChiefReply('Which one?\n\n---\n\n**STATUS: DECISION NEEDED**\n\n**DECIDE:** A or B? I recommend A.\n\n**RESULT:** Waiting on your pick.')).toBe('Which one?\n\nWaiting on your pick.\n\nA or B? I recommend A.');
    expect(plainChiefReply('**STATUS: NEEDS YOUR CHECK**\n\n**RESULT:** Installed.\n\n**YOU CHECK:** Does it open?')).toBe('Installed.\n\nDoes it open?');
    expect(plainChiefReply('---\n\n**STATUS: DONE**\n\n**RESULT:** Queued.')).toBe('Queued.');
    expect(plainChiefReply('Built.\n\n---\n\n**STATUS: DONE**\n\n**RESULT:** Built.\n\n**PROOF:** iPad not checked yet.')).toBe('Built.\n\niPad not checked yet.');
    expect(plainChiefReply('**STATUS: DONE**')).toBe('DONE');
  });
  it('leaves replies without a card and fenced examples alone', () => {
    for (const text of ['Hello\n\n---\n\nmore', '```\n**STATUS: DONE**\n**RESULT:** x\n```', '**Note:** fine']) expect(plainChiefReply(text)).toBe(text);
  });
  it('never flashes the card while it streams in', () => {
    const full = body + '\n\n---\n\n**STATUS: DONE**\n\n**RESULT:** The update is queued.';
    for (let i = body.length; i <= full.length; i++) expect(plainChiefReply(full.slice(0, i), true), full.slice(body.length, i)).toBe(body);
  });
});
