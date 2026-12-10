import { describe, expect, it } from "vitest";
import { parseItemsFile } from "./store";
import { buildTriagePrompt, sourceLabelFor, triageExample, type TriagePromptInput } from "./triage-prompt";
import type { Bucket } from "./types";

const bucket = (o: Partial<Bucket> & Pick<Bucket, "id" | "name" | "priority">): Bucket => ({
  code: "XX", workspaceId: "ws1", enabled: true, trigger: "new_message", sourceIds: [], conditions: { match: "all", rules: [{ id: "r1", field: "subject_body", op: "mentions", value: "invoice" }] },
  steps: [{ id: "s1", kind: "draft_reply", label: "Draft a reply", tool: "Gmail", asksIfUnsure: true }], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, ...o,
});
const now = Date.parse("2026-03-02T10:00:00.000Z");
const since = Date.parse("2026-02-23T10:00:00.000Z");
const input: TriagePromptInput = {
  identities: [
    { id: "gmail:a@co.com", kind: "gmail", address: "a@co.com", label: "Work", access: "read", scope: { mode: "auto", workspaces: [] } },
    { id: "calendar:b@home.org", kind: "calendar", address: "b@home.org", access: "read", scope: { mode: "auto", workspaces: [] } },
  ],
  buckets: [
    bucket({ id: "b-late", name: "Zebra late", priority: 5, stopIf: ["amount over 500"] }),
    bucket({ id: "b-early", name: "Alpha early", priority: 1, skillCheck: { skill: "support", question: "Is this a customer complaint?" }, stopIf: ["mentions a lawyer"] }),
    bucket({ id: "b-off", name: "Disabled one", priority: 0, enabled: false }),
  ],
  workspaces: [{ id: "ws1", name: "Work", color: "#111", order: 0, collapsed: false }],
  sources: [{ id: "src-gmail-a-co-com", kind: "gmail", account: "a@co.com", label: "Gmail · Work", workspaceId: "ws1", syncState: "live", paused: false }],
  since, now, outputPath: "/data/scout-inbox.json",
};

describe("buildTriagePrompt (v3)", () => {
  const p = buildTriagePrompt(input);
  it("names identities, buckets, output path, version, safety and stopIf texts", () => {
    for (const s of ["a@co.com", "b@home.org", "Alpha early", "Zebra late", "/data/scout-inbox.json", "version 3", '"version":3', "never send", "amount over 500", "mentions a lawyer", "Is this a customer complaint?"]) expect(p).toContain(s);
    expect(p).toContain("Not active, do not propose: Disabled one (b-off, disabled: do not route to it)");
    expect(p).not.toContain('"name":"Disabled one"');
  });
  it("routes the write through the host tool and forbids direct file writes", () => {
    expect(p).toContain("freddai_scout_write_inbox");
    expect(p).toContain("with `content` = the full ItemsFile v3 JSON");
    expect(p).toContain("never write files directly");
    expect(p).not.toContain("python3");
    expect(p).not.toContain("(overwrite)");
  });
  it("checks the issue first, then proposes provider changes instead of performing them", () => {
    expect(p).toContain("freddai_scout_issue_check");
    expect(p).toContain("{bucket_id, item_id, source_id, external_id, source_version}");
    expect(p).toContain("skip proposing for that item");
    expect(p.indexOf("Before proposing anything for an item, call `freddai_scout_issue_check`")).toBeGreaterThan(-1);
    expect(p.indexOf("freddai_scout_issue_check")).toBeLessThan(p.indexOf("call `freddai_scout_propose` {bucket_id"));
    expect(p).toContain("freddai_scout_propose");
    expect(p).toContain("(label, draft_reply, send, archive, forward, unsubscribe, create_task, update_note)");
    expect(p).toContain("Exact args per kind");
    expect(p).toContain("Drafting is included as a proposal action, not performed");
    expect(p).toContain("Never perform a proposed action in this run");
  });
  it("renders services identities and the read-only services paragraph", () => {
    const q = buildTriagePrompt({ ...input, identities: [{ id: "gmail:a@co.com", kind: "gmail", address: "a@co.com", access: "read", via: "services", scope: { mode: "auto", workspaces: [] } }], services: [{ id: "gmail:a@co.com", toolkit: "gmail", label: "Gmail", account: "a@co.com", via: "services" }] });
    expect(q).toContain("via services MCP (gmail)");
    expect(q).toContain("mcp__services__<TOOL>");
    expect(q).toContain("GMAIL_FETCH_EMAILS");
    expect(q).toContain("write tools (send, create, delete, update, reply and similar) are unavailable and must not be attempted");
    expect(q).toContain("record it in the output's `unreadable` list");
    expect(buildTriagePrompt(input)).toContain("a@co.com");
  });
  it("has unreadable in the embedded example and it parses", () => {
    expect(triageExample(now).unreadable).toEqual([{ sourceId: "src-slack-acme", error: expect.any(String) }]);
    expect(parseItemsFile(JSON.stringify(triageExample(now))).unreadable).toHaveLength(1);
    expect(p).toContain('"unreadable":[{"sourceId"');
  });
  it("gives the since timestamp in ISO", () => { expect(p).toContain("2026-02-23T10:00:00.000Z"); });
  it("lists buckets sorted by priority", () => { expect(p.indexOf("Alpha early")).toBeLessThan(p.indexOf("Zebra late")); });
  it("stays under 2500 words", () => { expect(p.split(/\s+/).length).toBeLessThan(2500); });
  it("asks for a 0..1 confidence that the owner bucket is right, shown by Baby monitor", () => {
    expect(p).toContain("how sure you are that ownerBucketId is the right bucket");
    expect(p).toContain("Baby monitor");
  });
  it("embeds a sample that parses as ItemsFile v3", () => {
    const m = p.match(/^(\{"version":3,"generated".*\})$/m);
    expect(m).toBeTruthy();
    const parsed = parseItemsFile(m![1]!);
    expect(parsed.items.map(i => i.status)).toEqual(["to_check", "handled", "waiting"]);
    expect(parsed.items[0]!.run?.steps.length).toBeGreaterThan(0);
    expect(parsed.items[0]!.draft?.status).toBe("waiting");
    expect(() => parseItemsFile(JSON.stringify(triageExample(now)))).not.toThrow();
  });
});

describe("buildTriagePrompt step flags and private skills", () => {
  const steps = [
    { id: "s1", kind: "draft_reply" as const, label: "Draft a reply" },
    { id: "s2", kind: "label" as const, label: "Label it DISABLEDSTEP", enabled: false },
    { id: "s3", kind: "use_skill" as const, label: "Use tone skill", skillName: "tone" },
  ];
  const b = bucket({ id: "b-skill", name: "Skilled", priority: 1, steps });
  it("skips disabled steps and names the skill without embedding it", () => {
    const p = buildTriagePrompt({ ...input, buckets: [b], bucketSkills: { "b-skill": { tone: { skill: "tone", dir: "/d/scout-skills/b-skill/tone", instructions: "Be warm PRIVATEBODY", files: ["/d/scout-skills/b-skill/tone/price.pdf"] } } } });
    expect(p).not.toContain("DISABLEDSTEP");
    expect(p).not.toContain("PRIVATEBODY");
    expect(p).not.toContain("price.pdf");
    expect(p).not.toContain("privateSkill");
    expect(p).toContain('"kind":"use_skill"');
    expect(p).toContain('"skill":"tone"');
  });
  it("does not throw without loaded skills and tells the agent to propose, not perform, use_skill", () => {
    const p = buildTriagePrompt({ ...input, buckets: [b] });
    expect(p).toContain('{step_id, kind:"use_skill", args:{skill:');
    expect(p).toContain("A use_skill step is NOT done by you");
    expect(p).toContain("Do not set a stop_reason just because a skill is involved");
  });
});

describe("buildTriagePrompt activation, services Gmail and suggestions", () => {
  const steps = [{ id: "nl-st1", kind: "unsubscribe" as const, label: "Unsubscribe" }, { id: "nl-st2", kind: "archive" as const, label: "Archive it" }];
  const svcIdentity = { id: "gmail:me@gmail.com", kind: "gmail" as const, address: "me@gmail.com", access: "read_write" as const, via: "services", scope: { mode: "auto" as const, workspaces: [] } };
  const base: TriagePromptInput = {
    ...input,
    identities: [svcIdentity],
    services: [{ id: "gmail:me@gmail.com", toolkit: "gmail", label: "Gmail", account: "me@gmail.com", via: "services", sourceId: "svc-ca_1", serviceId: "ca_1" }],
    buckets: [
      bucket({ id: "nl", name: "Newsletters", priority: 1, steps }),
      bucket({ id: "auto", name: "Auto one", priority: 2 }),
      bucket({ id: "draft", name: "Draft one", priority: 3 }),
      bucket({ id: "paused", name: "Paused one", priority: 4 }),
      bucket({ id: "sug-x", name: "Old suggestion", priority: 5, enabled: false, suggested: true }),
    ],
    activation: { nl: { mode: "training" }, auto: { mode: "automatic" }, draft: { mode: "draft" }, paused: { mode: "training", paused: true } },
    knownItems: [{ id: "gmail:me@gmail.com:t1", status: "ignored" }, { id: "gmail:me@gmail.com:t2", status: "new" }],
  };
  const p = buildTriagePrompt(base);
  it("lists training and automatic buckets as activated with step ids, the rest as not active", () => {
    expect(p).toContain("Activated (propose for these): Newsletters (nl, training); Auto one (auto, automatic).");
    expect(p).toContain("Not active, do not propose: Draft one (draft); Paused one (paused)");
    expect(p).toContain('"id":"nl","activated":true,"mode":"training"');
    expect(p).toContain('"id":"nl-st1","kind":"unsubscribe"');
    expect(p).toContain("Already suggested, do not suggest again: Old suggestion");
    expect(p).not.toContain('"name":"Old suggestion"');
  });
  it("gives the services Gmail fetch and the item field mapping", () => {
    expect(p).toContain('{"account":"<address>","query":"in:inbox newer_than:7d","max_results":100}');
    expect(p).toContain('"thread_id":"<threadId>"');
    expect(p).toContain("Never call GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID");
    for (const s of ["externalId = that messageId", "externalThreadId = threadId", "labels = its labelIds", "account:<the mailbox address>", "CATEGORY_PROMOTIONS", "cold pitches", "Dependabot"]) expect(p).toContain(s);
    expect(p).toContain("-> source id svc-ca_1");
    expect(p).toContain('"id":"svc-ca_1","kind":"gmail","account":"me@gmail.com"');
    expect(p).toContain('"serviceId":"ca_1"');
  });
  it("pins the exact proposal args", () => {
    for (const s of ["archive {account, message_ids:[", "draft_reply {account, thread_id, to:<sender email>, body}", "unsubscribe {account, message_id:<newest messageId>}", "create_task {title:", "ONCE per matching item", "stop_reason", "Leave `tool` out"]) expect(p).toContain(s);
  });
  it("keeps settled items and asks for suggestedBuckets", () => {
    expect(p).toContain('"gmail:me@gmail.com:t1":"ignored"');
    expect(p).not.toContain('"gmail:me@gmail.com:t2"');
    expect(p).toContain('"suggestedBuckets" entry, at most 5');
    expect(p).toContain("kinds: archive, label, unsubscribe, draft_reply, read_thread, create_task, notify, log");
  });
  it("makes the run read EVERY services Gmail account through freddai_scout_read_mail, one call per address", () => {
    const second = { ...svcIdentity, id: "gmail:lucy@co.com", address: "lucy@co.com" };
    const q = buildTriagePrompt({ ...base, identities: [svcIdentity, second], services: [...base.services!, { id: "gmail:lucy@co.com", toolkit: "gmail", label: "Gmail", account: "lucy@co.com", via: "services", sourceId: "svc-ca_2", serviceId: "ca_2" }] });
    expect(q).toContain("GMAIL VIA SERVICES (me@gmail.com, lucy@co.com)");
    expect(q).toContain("freddai_scout_read_mail");
    expect(q).toContain("ONCE PER ADDRESS");
    expect(q).toContain("never call GMAIL_FETCH_EMAILS for these");
    expect(q).toContain("-> source id svc-ca_1");
    expect(q).toContain("-> source id svc-ca_2");
    expect(q).toContain("record the failed one in `unreadable`");
  });
  it("omits the services Gmail block when no identity is via services", () => { expect(buildTriagePrompt(input)).not.toContain("GMAIL VIA SERVICES"); });
  it("stays under 2500 words with everything on", () => { expect(p.split(/\s+/).length).toBeLessThan(2500); });
});

describe("buildTriagePrompt current inbox and suggestions", () => {
  it("states the inbox is EMPTY when there are no known items", () => {
    const e = buildTriagePrompt({ ...input, knownItems: [] });
    expect(e).toContain("The inbox is currently EMPTY");
    expect(e).toContain("Do not search for, read, or ask for the inbox file");
    expect(e).toContain("Never finish without calling freddai_scout_write_inbox");
  });
  it("states the count when known items exist", () => {
    const e = buildTriagePrompt({ ...input, knownItems: [{ id: "a", status: "handled" }, { id: "b", status: "new" }] });
    expect(e).toContain("The current inbox has 2 items");
    expect(e).not.toContain("currently EMPTY");
  });
  it("names the Newsletters archetype with unsubscribe and archive", () => {
    const e = buildTriagePrompt(input);
    expect(e).toContain('"Newsletters" (steps unsubscribe, archive)');
    expect(e).toContain("Cold pitches");
    expect(e).toContain("Alerts to tasks");
  });
});

describe("buildTriagePrompt update_note steps", () => {
  const noteStep = { id: "st-note", kind: "update_note" as const, label: "Keep a note updated", tool: "Scout", detail: "Only keep what concerns the whole school. Drop entries older than two months.", noteTitle: "School digests" };
  const mk = (notes?: NonNullable<TriagePromptInput["activation"]>[string]["notes"]) => buildTriagePrompt({
    ...input, buckets: [bucket({ id: "bn", name: "School", priority: 1, steps: [noteStep] })],
    activation: { bn: { mode: "automatic", notes } },
  });
  const p = mk([{ step_id: "st-note", note_id: "note-bn-st-note", title: "School digests", workspace_id: null, markdown: "- 2026-11-01 \u00b7 Picture day Fri (from \"Digest\")", updated_at: 1 }]);
  it("includes instructions, title, current note text and the proposal rule", () => {
    expect(p).toContain('NOTE step st-note of bucket "School" (bn). Title: "School digests"');
    expect(p).toContain("Only keep what concerns the whole school");
    expect(p).toContain("Picture day Fri");
    expect(p).toContain("note_markdown: the FULL new note");
    expect(p).toContain("note_unchanged: true");
    expect(p).toContain("update_note {note_markdown, note_summary, note_unchanged}");
  });
  it("shows (empty) when the note does not exist and omits the block without update_note steps", () => {
    expect(mk([{ step_id: "st-note", note_id: "n", title: "", workspace_id: null, markdown: "", updated_at: null }])).toContain("Current note:\n(empty)");
    expect(buildTriagePrompt(input)).not.toContain("NOTES. Steps of kind update_note");
  });
  it("stays under 2500 words", () => { expect(p.split(/\s+/).length).toBeLessThan(2500); });
});

describe("sourceLabelFor", () => {
  it("does not prefix a label that already carries the kind, so repeated syncs do not grow it", () => {
    const id = { kind: "gmail" as const, address: "me@gmail.com" };
    const first = sourceLabelFor({ ...id, label: "Gmail" });
    expect(first).toBe("Gmail · me@gmail.com");
    let label = first;
    for (let i = 0; i < 5; i++) label = sourceLabelFor({ ...id, label });
    expect(label).toBe("Gmail · me@gmail.com");
    expect(sourceLabelFor({ ...id, label: "Gmail · Gmail · Gmail · me@gmail.com" })).toBe("Gmail · me@gmail.com");
    expect(sourceLabelFor({ ...id, label: "Work" })).toBe("Gmail · Work");
  });
});

describe("archived examples in the triage prompt", () => {
  it("lists archived snapshots as past positive examples, marked not to be acted on", () => {
    const b = bucket({ id: "b-arch", name: "Old invoices", priority: 1, examples: { positive: [], negative: [], archived: [{ messageId: "m1", threadId: "t1", account: "a@co.com", from: "Ann <ann@x.com>", subject: "Invoice 42", snippet: "Please find attached", date: 1, addedAt: 2 }] } });
    const p = buildTriagePrompt({ ...input, buckets: [b] });
    expect(p).toContain('"from":"Ann <ann@x.com>","subject":"Invoice 42","snippet":"Please find attached","pastExample":true');
    expect(p).toContain("pastExample are archived mail");
    expect(p).toContain("never list, route, propose for or act on them");
  });
});

describe("triage prompt has no projects", () => {
  it("describes workspaces and their inboxes, tells the agent an item belongs to its inbox's workspace, and forbids projects", () => {
    const p = buildTriagePrompt(input);
    expect(p).toContain("WORKSPACES AND INBOXES");
    expect(p).toContain("An item belongs to its inbox");
    expect(p).toContain("There are no projects");
    expect(p).toContain('Do not send "projects" or "projectId"');
    expect(p).toContain("src-gmail-a-co-com (Gmail · Work, workspace ws1)");
    const example = JSON.parse(p.match(/^(\{"version":3,"generated".*\})$/m)![1]!) as { projects?: unknown; items: Record<string, unknown>[]; sources: Record<string, unknown>[] };
    expect("projects" in example).toBe(false);
    expect(example.items.some(i => "projectId" in i)).toBe(false);
    expect(example.sources[0]).toMatchObject({ workspaceId: "ws1" });
  });
});
