/**
 * In-memory fake of the Mac's Scout host for the offline companion fixture and tests. One instance per fixture client.
 * Answers every `ScoutOperation` the way the host does (same JSON shapes as the desktop clients expect) and
 * mutates its own state on writes so the UI reflects them. Never imported by device builds.
 */
import type { Workspace } from '@freddai/shared/agent/types';
import type { ActivateArgs, AutoBucketState, AutoMode, Proposal, PropState } from '../../desktop/scout/auto-api';
import type { FeedEntry } from '../../desktop/scout/feed/feed-model';
import type { Bucket, BucketStep, BucketsFile, Item, ItemsFile, Source, SourcePrefsFile, StepKind } from '../../desktop/scout/types';
import type { RawNote } from '../../desktop/scout/notes/notes-api';
import type { ScoutOperation } from './types';

const min = 60_000, hour = 3_600_000, day = 24 * hour;

export const SCOUT_FIXTURE_WORKSPACES: Workspace[] = [
  { id: 'ws-work', name: 'Work', color: '#7c6cf0', projects: ['lucy-web', 'freddai'] },
  { id: 'ws-home', name: 'Home', color: '#2fa37a', projects: ['dormouse-rive'] },
];

type Json = Record<string, unknown>;
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const step = (id: string, kind: StepKind, label: string): BucketStep => ({ id, kind, label });

export function createScoutFixture(now = Date.now()) {
  const sources: Source[] = [
    { id: 'src-work', kind: 'gmail', account: 'denis@lucyweb.example', label: 'Gmail · Work', nickname: 'Work', workspaceId: 'ws-work', projectId: 'lucy-web', syncState: 'live', lastSyncedAt: now - 4 * min, paused: false, serviceId: 'svc-work', provider: 'imap' },
    { id: 'src-personal', kind: 'gmail', account: 'denis@home.example', label: 'Gmail · Personal', syncState: 'live', lastSyncedAt: now - 4 * min, paused: false, serviceId: 'svc-personal', provider: 'imap' },
    { id: 'src-old', kind: 'gmail', account: 'denis@oldco.example', label: 'Gmail · Old Co', nickname: 'Old Co', workspaceId: 'ws-home', syncState: 'paused', lastSyncedAt: now - 3 * day, paused: true, serviceId: 'svc-old', provider: 'imap' },
    // A mailbox whose last sync failed, for the Sources tab's error state.
    { id: 'src-broken', kind: 'gmail', account: 'denis@sideco.example', label: 'Gmail · Side Co', syncState: 'error', lastSyncedAt: now - 2 * day, lastError: 'Gmail refused the sign-in: the token expired. Reconnect it in Freddai on your Mac.', lastErrorAt: now - hour, paused: false, serviceId: 'svc-broken', provider: 'imap' },
  ];
  const person = (name: string, email: string) => ({ name, email });
  const email = (id: string, sourceId: string, ws: string, title: string, from: ReturnType<typeof person>, status: Item['status'], lane: Item['lane'], ago: number, body: string, extra: Partial<Item> = {}): Item => ({
    id, sourceId, workspaceId: ws, type: 'email', title, preview: body.slice(0, 90), status, lane, receivedAt: now - ago, from, followThrough: false, pinned: false,
    data: { kind: 'email', account: sourceId === 'src-work' ? 'denis@lucyweb.example' : sourceId === 'src-personal' ? 'denis@home.example' : 'denis@oldco.example', thread: [{ id: `${id}-m1`, from, at: now - ago, body }] }, ...extra,
  });
  const items: Item[] = [
    email('gmail:src-work:a1b2c3d4e5f6', 'src-work', 'ws-work', 'Can you resend the March invoice?', person('Tom Baker', 'tom@cbas.example'), 'to_check', 'focus', 20 * min, 'Hi Denis, could you resend the March invoice and a payment link? Thanks, Tom.', { ownerBucketId: 'b-clients', confidence: 0.91, proposalId: 'p-1' }),
    email('gmail:src-work:b2c3d4e5f6a1', 'src-work', 'ws-work', 'Pilot pricing for next term', person('Steven Hyde', 'steven@boise.example'), 'to_check', 'focus', 50 * min, 'Could you send pilot pricing for 3 sections next term?', { ownerBucketId: 'b-clients', confidence: 0.84, proposalId: 'p-2' }),
    email('gmail:src-personal:c3d4e5f6a1b2', 'src-personal', '', 'Your electricity bill is ready', person('Octopus Energy', 'no-reply@octopus.example'), 'to_check', 'backlog', 3 * hour, 'Your latest bill of 84.20 is ready to view.', { ownerBucketId: 'b-bills', confidence: 0.97, proposalId: 'p-3' }),
    email('gmail:src-work:d4e5f6a1b2c3', 'src-work', 'ws-work', 'Quote follow-up', person('Maya Chen', 'maya@acme.example'), 'needs_review', 'focus', 5 * hour, 'Following up on the quote we sent on Monday. Any thoughts?', { stoppedFor: 'low confidence (62%)', confidence: 0.62 }),
    email('gmail:src-work:e5f6a1b2c3d4', 'src-work', 'ws-work', 'Waiting on legal sign-off', person('Priya Nair', 'priya@lucyweb.example'), 'waiting', 'focus', day, 'We are waiting on legal. Will update when we hear back.', { waiting: { on: 'Legal', what: 'contract sign-off', nudgeAt: now + day } }),
    email('gmail:src-personal:f6a1b2c3d4e5', 'src-personal', '', 'This week in AI', person('The Neuron', 'news@neuron.example'), 'handled', 'backlog', 2 * hour, 'Ten things that happened in AI this week.', { ownerBucketId: 'b-news', proposalId: 'p-4', autoRun: { text: 'Auto-ran: summarised to Feed', confidence: 0.95, undoable: true } }),
    email('gmail:src-work:a1b2c3d4e5f7', 'src-work', 'ws-work', 'Sprint retro notes', person('Priya Nair', 'priya@lucyweb.example'), 'done', 'backlog', 2 * day, 'Notes from the retro are in the doc.'),
    email('gmail:src-personal:b2c3d4e5f6a8', 'src-personal', '', 'Flash sale: 40% off', person('ShopCo', 'deals@shopco.example'), 'ignored', 'backlog', 4 * hour, 'Only today.', { ownerBucketId: 'b-news', proposalId: 'p-5' }),
    email('gmail:src-work:a7b8c9d0e1f2', 'src-work', 'ws-work', 'Invoice reminder: INV-2041', person('Accounts at Acme', 'ar@acme.example'), 'needs_review', 'backlog', 6 * hour, 'Friendly reminder that INV-2041 is due on the 30th.', { ownerBucketId: 'b-clients', stoppedFor: 'client messages always get your eyes' }),
    email('gmail:src-personal:b8c9d0e1f2a3', 'src-personal', '', 'Parcel delivery window', person('Royal Post', 'track@royalpost.example'), 'needs_review', 'focus', 90 * min, 'Your parcel arrives between 14:00 and 16:00 tomorrow.'),
    email('gmail:src-work:c9d0e1f2a3b4', 'src-work', 'ws-work', 'Demo agenda for Thursday?', person('Dana Okafor', 'dana@northfield.example'), 'to_check', 'focus', 35 * min, 'Hi Denis, could you send the agenda and two time slots for Thursday\'s demo? Thanks, Dana.', { ownerBucketId: 'b-clients', confidence: 0.88, proposalId: 'p-6' }),
  ];
  items.forEach(i => { i.externalThreadId ??= `t-${i.id}`; i.externalId ??= `m-${i.id}`; });
  const inbox: ItemsFile = { version: 3, generated: now, lastSyncedAt: now - 4 * min, sources, workspaces: SCOUT_FIXTURE_WORKSPACES.map((w, i) => ({ id: w.id, name: w.name, color: w.color, order: i, collapsed: false })), items };
  let prefs: SourcePrefsFile = { version: 1, sources: { 'src-old': { paused: true } } };
  const bucket = (id: string, name: string, code: string, priority: number, steps: BucketStep[], over: Partial<Bucket> = {}): Bucket => ({
    id, name, code, workspaceId: null, enabled: true, priority, trigger: 'new_message', sourceIds: [], conditions: { match: 'all', rules: [{ id: `${id}-c1`, field: 'subject_body', op: 'mentions', value: name.toLowerCase() }] },
    steps, stopIf: [], followThrough: false, createdAt: now - 30 * day, updatedAt: now - 2 * day, ...over,
  });
  let buckets: BucketsFile = {
    version: 2, rulesLearned: [], settings: { openrouterModel: 'anthropic/claude-sonnet-4.5', classifierModel: 'typesafe/jev-1.14' },
    buckets: [
      bucket('b-clients', 'Client requests', 'CR', 0, [step('s1', 'read_thread', 'Read the thread'), step('s2', 'draft_reply', 'Draft a reply'), step('s3', 'log', 'Log in CRM')], { workspaceId: 'ws-work', sourceIds: ['src-work'], description: 'Customers asking for invoices, pricing or help.' }),
      bucket('b-bills', 'Bills', 'BI', 1, [step('s1', 'label', 'Label as Bills'), step('s2', 'archive', 'Archive')], { sourceIds: ['src-work'] }),
      bucket('b-news', 'Newsletters', 'NL', 2, [step('s1', 'feed', 'Summarise to Feed'), step('s2', 'archive', 'Archive')], { sourceIds: ['src-personal'] }),
      bucket('b-cold', 'Cold pitches', 'CP', 3, [step('s1', 'draft_reply', 'Draft a polite decline'), step('s2', 'archive', 'Archive')], { enabled: false }),
      // Several rule kinds and step kinds (including a skill step the phone cannot edit), for the bucket editor.
      bucket('b-vip', 'VIP senders', 'VS', 4, [
        { ...step('s1', 'label', 'Label as VIP'), detail: 'VIP' }, { ...step('s2', 'notify', 'Notify me') }, { ...step('s3', 'snooze', 'Snooze until'), snoozeRule: 'tomorrow_morning' as const },
        { ...step('s4', 'use_skill', 'Use a skill'), skillName: 'vip-triage', models: [{ agent: 'acct-1', model: 'freddai-level:high', effort: 'high' }] }, step('s5', 'archive', 'Archive'),
      ], { sourceIds: ['src-personal'], conditions: { match: 'any', rules: [
        { id: 'b-vip-c1', field: 'from', op: 'is_in', value: '@acme.example, @boise.example' }, { id: 'b-vip-c2', field: 'subject_body', op: 'mentions', value: 'urgent, contract' },
        { id: 'b-vip-c3', field: 'attachment', op: 'is', value: 'yes' },
      ] } }),
    ],
  };
  const activations: Record<string, { mode: AutoMode; revision: string | null; paused: boolean }> = {
    'b-clients': { mode: 'training', revision: 'rev-b-clients-1', paused: false },
    'b-bills': { mode: 'automatic', revision: 'rev-b-bills-1', paused: false },
    'b-news': { mode: 'automatic', revision: 'rev-b-news-1', paused: true },
    'b-cold': { mode: 'draft', revision: null, paused: false },
    'b-vip': { mode: 'draft', revision: null, paused: false },
  };
  const action = (step_id: string, kind: string, tool: string, destination: string | null) => ({ step_id, kind, tool, support: 'enforced' as const, account: 'denis@lucyweb.example', destination, args: {}, args_hash: `h-${step_id}-${kind}` });
  const proposal = (id: string, itemId: string, bucketId: string, state: PropState, over: Partial<Proposal> = {}): Proposal => ({
    id, request_id: `req-${id}`, issue_id: `iss-${id}`, bucket_id: bucketId, bucket_revision: activations[bucketId]?.revision ?? 'rev', item_id: itemId, evidence: [{ source: 'Gmail', text: items.find(i => i.id === itemId)?.preview ?? '' }],
    actions: [action('s1', 'read_thread', 'Gmail', null), action('s2', 'draft_reply', 'Gmail draft', 'sender')], stop_reason: null, state, created_at: now - 15 * min, decided_at: null, approved_revision: null, run_thread: null, results: [], ...over,
  });
  const proposals: Proposal[] = [
    proposal('p-1', items[0]!.id, 'b-clients', 'pending'),
    proposal('p-2', items[1]!.id, 'b-clients', 'pending', { created_at: now - 45 * min, stop_reason: 'client messages always get your eyes' }),
    proposal('p-3', items[2]!.id, 'b-bills', 'pending', { actions: [action('s1', 'label', 'Gmail label', 'Bills'), action('s2', 'archive', 'Gmail archive', null)] }),
    // A reply that sends mail: the phone shows the outgoing message (recipient, subject, body) before it approves.
    proposal('p-6', items.find(i => i.proposalId === 'p-6')!.id, 'b-clients', 'pending', { created_at: now - 30 * min, actions: [
      action('s1', 'read_thread', 'Gmail', null),
      { ...action('s2', 'send', 'Gmail send', 'dana@northfield.example'), args: { mode: 'reply', to: ['dana@northfield.example'], subject: 'Re: Demo agenda for Thursday?', body: 'Hi Dana,\n\nThursday works. Here is the plan for the demo:\n\n1. Authoring walkthrough (20 min)\n2. The student view (15 min)\n3. Questions (10 min)\n\nI can do 10:00 or 14:30. Which suits you?\n\nBest,\nDenis' } },
    ] }),
    proposal('p-4', items[5]!.id, 'b-news', 'executed', { decided_at: now - 2 * hour, decided_by: 'automatic', approval_origin: 'automatic', undoable: true, actions: [action('s1', 'feed', 'Scout feed', null), action('s2', 'archive', 'Gmail archive', null)], results: [{ step_id: 's1', claim_id: null, state: 'done' }, { step_id: 's2', claim_id: null, state: 'done' }] }),
    proposal('p-5', items[7]!.id, 'b-news', 'failed', { decided_at: now - 4 * hour, decided_by: 'automatic', approval_origin: 'automatic', actions: [action('s1', 'archive', 'Gmail archive', null)], results: [{ step_id: 's1', claim_id: null, state: 'failed', error: 'Gmail refused the archive: the message no longer exists.' }] }),
  ];
  const feed: FeedEntry[] = [
    ['f-1', 'This week in AI', 'The Neuron', 'news@neuron.example', 'Ten launches this week, led by a cheaper reasoning model and a new open-weights release.', 2 * hour],
    ['f-2', 'Your weekly digest', 'Hacker Digest', 'digest@hn.example', 'Top story: a deep dive into SQLite internals. Rust 1.90 lands.', 7 * hour],
    ['f-3', 'Product updates for November', 'Linear', 'updates@linear.example', 'Project updates, a faster command menu and cycle automations.', day],
    ['f-4', 'The Sunday Long Read', 'Aeon', 'read@aeon.example', 'An essay on why attention is a moral skill, with three reading suggestions.', 2 * day],
    ['f-5', 'Market notes', 'Stratechery', 'ben@strat.example', 'Why platform shifts reward patient incumbents; a note on bundling.', 3 * day],
  ].map(([id, subject, fromName, fromEmail, summary, ago]) => ({
    id: id as string, itemId: `feed-${id}`, account: id === 'f-3' || id === 'f-5' ? 'denis@lucyweb.example' : 'denis@home.example', threadId: `t-${id}`, messageId: `m-${id}`, bucketId: 'b-news', bucketName: 'Newsletters', fromName: fromName as string, fromEmail: fromEmail as string,
    subject: subject as string, summary: summary as string, highlights: ['Key point one', 'Key point two'], receivedAt: new Date(now - (ago as number)).toISOString(), createdAt: new Date(now - (ago as number) + 5 * min).toISOString(), model: 'fixture',
  }));
  const notes: RawNote[] = [
    { id: 'n-1', title: 'Client requests', bucketId: 'b-clients', stepId: 's3', workspaceId: 'ws-work', markdown: '# Client requests\n\n- Tom Baker (CBAS): invoice resend pending\n- Steven Hyde: pilot pricing for 3 sections', updatedAt: now - 30 * min, updatedBy: 'p-1', readAt: now - day, history: [{ at: now - day, markdown: '# Client requests\n\n- Tom Baker (CBAS): invoice resend pending' }] },
    { id: 'n-2', title: 'Newsletter highlights', bucketId: 'b-news', stepId: 's1', workspaceId: null, markdown: '# Newsletter highlights\n\n- Cheaper reasoning model launched\n- SQLite deep dive', updatedAt: now - 3 * hour, readAt: now - 3 * hour, history: [] },
  ];

  const item = (id: string) => items.find(i => i.id === id);
  const find = (id: unknown) => { const p = proposals.find(x => x.id === id); if (!p) throw new Error(`Proposal ${String(id)} not found`); return p; };
  const publicProposal = (p: Proposal) => clone(p);
  const bucketState = (b: Bucket): AutoBucketState => {
    const a = activations[b.id] ?? { mode: 'draft' as AutoMode, revision: null, paused: false };
    return { bucket_id: b.id, name: b.name, mode: a.mode, revision: a.revision, current_revision: `rev-${b.id}-1`, enforcement: a.mode === 'draft' ? null : 'enforced', paused: a.paused, warnings: [], account: null, project: null,
      open_issues: items.filter(i => i.ownerBucketId === b.id && i.status === 'to_check').length, pending_proposals: proposals.filter(p => p.bucket_id === b.id && p.state === 'pending').length };
  };
  const fileOf = (name: unknown): Json => {
    const wrap = (v: unknown) => ({ exists: true, content: JSON.stringify(v) });
    if (name === 'scout-inbox.json') return wrap(inbox);
    if (name === 'scout-buckets.json') return wrap(buckets);
    if (name === 'scout-source-prefs.json') return wrap(prefs);
    if (name === 'scout-sources.json') return wrap({ version: 1, harnesses: [] });
    if (name === 'scout-checks.json') return { exists: false, content: null };
    throw new Error(`${JSON.stringify(name)} is not a readable Scout data file`);
  };

  async function call(operation: ScoutOperation, input: unknown): Promise<unknown> {
    const p = (input ?? {}) as Json;
    switch (operation) {
      case 'scout_auto_state': return clone({ buckets: buckets.buckets.map(bucketState) });
      case 'scout_auto_proposals': return clone({ proposals: proposals.filter(x => (!p.state || x.state === p.state) && (!p.bucket_id || x.bucket_id === p.bucket_id)).map(publicProposal) });
      case 'scout_auto_run_status': return { proposal: publicProposal(find(p.proposal_id)), run: null };
      case 'scout_auto_respond': {
        const prop = find(p.id);
        if (prop.state !== 'pending' && !(prop.state === 'failed' && p.decision === 'approve')) return { proposal: publicProposal(prop), unchanged: true };
        if (p.decision === 'reject') { prop.state = 'rejected'; prop.decided_at = Date.now(); const it = item(prop.item_id); if (it) it.status = 'ignored'; return { proposal: publicProposal(prop) }; }
        if (p.decision !== 'approve') throw new Error('decision must be approve or reject');
        if (activations[prop.bucket_id]?.paused) throw new Error('This bucket is paused. Resume it before approving; the proposal stays pending.');
        prop.state = 'executed'; prop.decided_at = Date.now(); prop.decided_by = 'user'; prop.approval_origin = 'user'; prop.undoable = !prop.actions.some(a => a.kind === 'send' || a.kind === 'forward'); // a sent email cannot be undone
        prop.results = prop.actions.map(a => ({ step_id: a.step_id, claim_id: null, state: 'done' }));
        const it = item(prop.item_id); if (it) { it.status = 'handled'; it.proposalId = prop.id; }
        return { proposal: publicProposal(prop) };
      }
      case 'scout_auto_issue_action': {
        const prop = proposals.find(x => x.issue_id === p.id) ?? find(String(p.id).replace(/^iss-/, ''));
        const it = item(prop.item_id);
        if (p.action === 'dismiss') { prop.state = 'rejected'; if (it) it.status = 'ignored'; } else if (p.action === 'snooze') { prop.state = 'rejected'; if (it) { it.status = 'snoozed'; it.snoozedUntil = typeof p.until === 'number' ? p.until : Date.now() + 4 * hour; } } else if (p.action === 'reopen') { prop.state = 'pending'; if (it) it.status = 'to_check'; }
        return { issue: { id: prop.issue_id, bucket_id: prop.bucket_id, item_id: prop.item_id, source_id: it?.sourceId ?? '', external_id: '', source_version: '', state: p.action === 'snooze' ? 'snoozed' : 'dismissed', occurrences: 1, first_seen: prop.created_at, last_seen: Date.now(), snoozed_until: null, proposal_id: prop.id, note: null } };
      }
      case 'scout_auto_undo': {
        const prop = find(p.proposal_id);
        if (prop.state === 'undone') return { proposal: publicProposal(prop), undone: [], irreversible: [], unchanged: true };
        if (prop.state !== 'executed' || !prop.undoable) throw new Error('Nothing to undo on this proposal.');
        prop.state = 'undone'; prop.undone_at = Date.now(); prop.undoable = false;
        const it = item(prop.item_id); if (it) { it.status = 'to_check'; delete it.autoRun; }
        return { proposal: publicProposal(prop), undone: prop.actions.map(a => a.step_id), irreversible: [] };
      }
      case 'scout_auto_activate': {
        const a = p as unknown as ActivateArgs;
        if (!buckets.buckets.some(b => b.id === a.bucket_id)) throw new Error(`Bucket ${a.bucket_id} not found`);
        activations[a.bucket_id] = { mode: a.mode, revision: a.mode === 'draft' ? null : a.revision, paused: false };
        return { bucket_id: a.bucket_id, revision: a.revision, mode: a.mode, enforcement: a.mode === 'draft' ? undefined : 'enforced', paused: false };
      }
      case 'scout_auto_pause': {
        const id = String(p.bucket_id); const a = activations[id]; if (!a) throw new Error(`Bucket ${id} not found`);
        a.paused = p.paused === true; return { bucket_id: id, revision: a.revision ?? '', mode: a.mode, paused: a.paused };
      }
      case 'scout_auto_delete_bucket': {
        const id = String(p.bucket_id); const before = buckets.buckets.length;
        buckets = { ...buckets, buckets: buckets.buckets.filter(b => b.id !== id) };
        const closed = proposals.filter(x => x.bucket_id === id && x.state === 'pending'); closed.forEach(x => { x.state = 'rejected'; });
        const had = id in activations; delete activations[id];
        return { removed_activation: had && before !== buckets.buckets.length, closed_proposals: closed.length };
      }
      case 'scout_auto_run_item': {
        const bucketId = String(p.bucket_id); const it = item(String(p.item_id)); if (!it) throw new Error(`Item ${String(p.item_id)} not found`);
        const created = proposal(`p-run-${proposals.length + 1}`, it.id, bucketId, 'pending', { manual: true, request_id: String(p.request_id ?? '') });
        proposals.push(created); it.status = 'to_check';
        return { proposal: publicProposal(created), run: null, awaiting_approval: true, held_reason: 'Baby monitor waits for your OK' };
      }
      case 'scout_sync_now': {
        inbox.lastSyncedAt = Date.now(); sources.forEach(s => { if (!s.paused) s.lastSyncedAt = inbox.lastSyncedAt; });
        return { syncedAt: inbox.lastSyncedAt, sources: sources.filter(s => !s.paused).map(s => ({ sourceId: s.id, fetched: 0, newItems: 0 })), matched: 0, proposed: 0, executed: 0, needsAgent: 0 };
      }
      case 'scout_feed_mark_read': {
        if (!Array.isArray(p.ids)) throw new Error('ids: must be an array of post ids');
        const ids = new Set(p.ids);
        const unread = feed.filter(entry => !entry.read && ids.has(entry.id));
        for (const entry of unread) entry.read = true;
        return { marked: unread.length };
      }
      case 'scout_feed_list': {
        const limit = typeof p.limit === 'number' ? p.limit : 20;
        const start = typeof p.before === 'string' ? Math.max(0, feed.findIndex(f => f.id === p.before) + 1) : 0;
        const page = feed.slice(start, start + limit);
        return clone({ entries: page, ...(start + limit < feed.length ? { nextBefore: page[page.length - 1]?.id } : {}) });
      }
      case 'scout_notes_list': return clone({ notes: notes.map(({ history: _h, ...n }) => n) });
      case 'scout_notes_get': { const n = notes.find(x => x.id === p.id); if (!n) throw new Error(`Note ${String(p.id)} not found`); return clone(n); }
      case 'scout_notes_mark_read': { const n = notes.find(x => x.id === p.id); if (!n) throw new Error(`Note ${String(p.id)} not found`); n.readAt = Math.max(n.readAt ?? 0, n.updatedAt); const { history: _h, ...rest } = n; return clone(rest); }
      case 'scout_inbox_read': return fileOf('scout-inbox.json');
      case 'scout_sources_read': return fileOf('scout-sources.json');
      case 'scout_file_read': return fileOf(p.name);
      case 'scout_sources_write': JSON.parse(String(p.content)); return { bytes: String(p.content).length };
      case 'scout_file_write': {
        const content = JSON.parse(String(p.content));
        if (p.name === 'scout-buckets.json') buckets = content as BucketsFile;
        else if (p.name === 'scout-source-prefs.json') {
          prefs = content as SourcePrefsFile;
          // The inbox's sources keep the user's choices from their last sync; the phone sees them through the prefs overlay.
        } else if (p.name !== 'scout-sources.json') throw new Error(`${JSON.stringify(p.name)} cannot be changed from your phone`);
        return { bytes: String(p.content).length };
      }
      case 'scout_mail_thread': {
        const threadId = String(p.thread_id ?? ''), messageId = String(p.message_id ?? '');
        const it = items.find(i => (threadId && i.externalThreadId === threadId) || (messageId && i.externalId === messageId));
        const fe = feed.find(f => (threadId && f.threadId === threadId) || (messageId && f.messageId === messageId));
        const addr = (name: string, email: string) => ({ name, email });
        if (it && it.data.kind === 'email') return clone({ thread_id: threadId || `t-${it.id}`, subject: it.title, messages: it.data.thread.map(m => ({ id: m.id, thread_id: threadId || `t-${it.id}`, from: addr(m.from.name, m.from.email ?? ''), to: [addr('Denis', String(p.account ?? ''))], cc: [], bcc: [], date: m.at, subject: it.title, snippet: m.body.slice(0, 80), text: m.body, labels: ['INBOX'], attachments: [] })) });
        if (fe) return { thread_id: fe.threadId, subject: fe.subject, messages: [{ id: fe.messageId, thread_id: fe.threadId, from: addr(fe.fromName, fe.fromEmail), to: [addr('Denis', fe.account)], cc: [], bcc: [], date: Date.parse(fe.receivedAt), subject: fe.subject, snippet: fe.summary, html: `<p>${fe.summary}</p><p><a href="https://example.com">Read online</a></p>`, labels: ['INBOX'], attachments: [] }] };
        throw new Error(`The Mac found no email for thread ${threadId || messageId || '(none)'}.`);
      }
      case 'scout_list_archived': return { messages: [] };
      case 'openrouter_status': return { configured: true, verified: true, error: null };
      case 'openrouter_decision_models': return [{ id: 'typesafe/jev-1.14', name: 'Jev 1.14' }];
      case 'openrouter_check_model': return { ok: true, supportsTools: true, error: null };
      case 'connectors_status': return { provider: 'IMAP', configured: true, verified: true, error: null, toolkits: [], services: sources.map(s => ({ id: s.serviceId ?? s.id, provider: 'imap', toolkit: 'gmail', label: s.label, account: s.account, status: 'active', connectedAt: null, lastError: null })) };
      case 'connectors_provider': return { provider: 'imap' };
    }
  }
  return { call, SCOUT_FIXTURE_WORKSPACES };
}
