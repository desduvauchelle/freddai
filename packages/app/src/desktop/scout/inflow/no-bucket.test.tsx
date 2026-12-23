import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NoBucketList } from "./NoBucketList";
import { InflowCheck } from "./InflowCheck";
import { CreateBucketDrawer } from "./CreateBucketDrawer";
import { bucketFromItems, commonSubjectPhrase, conditionsFromItems, groupBySource, noBucketItems, suggestBucketName, suggestBucketsFromItems } from "./inflow-model";
import { NOW, testCheck, testState } from "./test-state";
import { reduce } from "../scout-reducer";
import { clearUntouchedOwners, parseItemsFile } from "../store";
import { isUntouchedBucket, matchBucket } from "../model";
import { buildTriagePrompt, type TriagePromptInput } from "../triage-prompt";
import type { Bucket, Item, ScoutState } from "../types";

// jsdom lacks these; Radix menus and tooltips measure with ResizeObserver and use pointer-capture / scrollIntoView.
class RO { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal("ResizeObserver", RO);
Object.assign(Element.prototype, { hasPointerCapture: () => false, setPointerCapture: () => {}, releasePointerCapture: () => {}, scrollIntoView: () => {} });


afterEach(cleanup);

const mail = (id: string, name: string, over: Partial<Item> = {}): Item => ({
  id, sourceId: "s-gmail-lc", type: "email", title: `Subject ${id}`, preview: `Preview text for ${id}`, workspaceId: "w-lc", status: "new", lane: "focus",
  receivedAt: NOW - 3_600_000, followThrough: false, pinned: false, from: { name, email: `${name.toLowerCase().replace(/\W/g, "")}@x.com` }, data: { kind: "notification", app: "x" }, ...over,
});
const emptyBucket = (over: Partial<Bucket> = {}): Bucket => ({
  id: "bkt-new", name: "New bucket", code: "NB", workspaceId: null, enabled: true, priority: 9, trigger: "new_message", sourceIds: [], conditions: { match: "all", rules: [] },
  steps: [{ id: "st", kind: "label", label: "Label it", detail: "Clients" }], stopIf: [], followThrough: false, createdAt: 1, updatedAt: 1, ...over,
});
const withMail = (items: Item[], extraBuckets: Bucket[] = []): ScoutState => ({
  ...testState, items: { ...testState.items, items: [...testState.items.items, ...items] }, buckets: { ...testState.buckets, buckets: [...testState.buckets.buckets, ...extraBuckets] },
});

describe("Problem 1: an untouched bucket never owns or catches anything", () => {
  it("isUntouchedBucket: only a bucket with nothing to match on", () => {
    expect(isUntouchedBucket(emptyBucket())).toBe(true);
    expect(isUntouchedBucket(emptyBucket({ description: "Receipts" }))).toBe(false);
    expect(isUntouchedBucket(emptyBucket({ examples: { positive: ["a"], negative: [] } }))).toBe(false);
    expect(isUntouchedBucket(emptyBucket({ conditions: { match: "all", rules: [{ id: "r", field: "from", op: "is", value: "a@b.c" }] } }))).toBe(false);
  });
  it("matchBucket does not match with an untouched bucket (no catch-all)", () => {
    const m = matchBucket(emptyBucket(), mail("m1", "Ann"), { items: testState.items });
    expect(m.matches).toBe(false);
    expect(m.reasons.join(" ")).toMatch(/bucket is empty/);
  });
  it("the triage prompt does not offer an untouched bucket as a route", () => {
    const p = buildTriagePrompt({
      identities: [], buckets: [emptyBucket(), { ...emptyBucket({ id: "b-real", name: "Receipts", description: "Receipts" }), priority: 1 }], workspaces: [], projects: [], sources: [], since: 0, now: 1, outputPath: "/x.json",
    } as TriagePromptInput);
    expect(p).not.toContain('"name":"New bucket"');
    expect(p).not.toContain("New bucket (");
    expect(p).toContain('"name":"Receipts"');
  });
  it("clearUntouchedOwners clears ownerBucketId pointing at an untouched bucket and keeps real owners", () => {
    const file = parseItemsFile(JSON.stringify({ ...testState.items, items: [mail("a", "Ann", { ownerBucketId: "bkt-new", confidence: 1, alsoFits: [] }), mail("b", "Bo", { ownerBucketId: "b-client" })] }));
    const out = clearUntouchedOwners(file, { ...testState.buckets, buckets: [emptyBucket(), ...testState.buckets.buckets] });
    expect(out.items.find(i => i.id === "a")!.ownerBucketId).toBeUndefined();
    expect(out.items.find(i => i.id === "a")!.confidence).toBeUndefined();
    expect(out.items.find(i => i.id === "b")!.ownerBucketId).toBe("b-client");
    // No untouched bucket: same object back.
    expect(clearUntouchedOwners(file, testState.buckets)).toBe(file);
  });
});

describe("No bucket yet section", () => {
  const unowned = [mail("u1", "Ann Lee"), mail("u2", "Ann Lee"), mail("u3", "Bo Park", { labels: ["INBOX"] }), mail("u4", "Cy Wu", { ownerBucketId: "bkt-gone" })];
  const state = withMail([...unowned, mail("o1", "Dee", { ownerBucketId: "b-client" })]);
  const setup = () => {
    const p = { onOpenItem: vi.fn(), onDecision: vi.fn(), onOpenBucket: vi.fn(), onEditBucket: vi.fn(), onFinish: vi.fn(), onCreateBucket: vi.fn() };
    render(<InflowCheck state={state} now={NOW} check={testCheck} {...p} />);
    return p;
  };

  it("noBucketItems lists open items no existing bucket owns", () => {
    expect(noBucketItems(state, testCheck).map(i => i.id).sort()).toEqual(["u1", "u2", "u3", "u4"]);
  });
  it("renders a section with the count, one row per email, and keeps Needs review for real buckets", () => {
    setup();
    const section = screen.getByRole("region", { name: "No bucket yet" });
    expect(within(section).getByRole("heading", { name: /No bucket yet/ }).textContent).toContain("4");
    expect(within(section).getAllByTestId(/^nb-row-/)).toHaveLength(4);
    expect(within(screen.getByTestId("nb-row-u1")).getByText("Ann Lee")).toBeTruthy();
    expect(within(section).getByText(/Preview text for u1/)).toBeTruthy();
    const review = screen.getByRole("region", { name: "Needs review" });
    expect(within(review).queryByText("Unsorted")).toBeNull();
    expect(within(review).getByRole("region", { name: "Client requests" })).toBeTruthy();
    // Unread (status new, no labels) is bold; a message with labels but no UNREAD is not.
    expect(screen.getByTestId("nb-row-u1").hasAttribute("data-unread")).toBe(true);
    expect(screen.getByTestId("nb-row-u3").hasAttribute("data-unread")).toBe(false);
  });
  it("clicking a row opens the item panel with the queue", () => {
    const p = setup();
    fireEvent.click(within(screen.getByTestId("nb-row-u2")).getByText("Subject u2"));
    expect(p.onOpenItem).toHaveBeenCalledWith(expect.objectContaining({ itemId: "u2" }));
  });
  it("multi-select shows the toolbar; shift-click selects a range; select all; Clear; Create bucket passes the picked emails", () => {
    const p = setup();
    expect(screen.queryByTestId("no-bucket-toolbar")).toBeNull();
    const box = (id: string) => within(screen.getByTestId(`nb-row-${id}`)).getByRole("checkbox");
    const order = noBucketItems(state, testCheck).map(i => i.id);
    fireEvent.click(box(order[0]!));
    expect(screen.getByTestId("no-bucket-toolbar").textContent).toContain("1 selected");
    fireEvent.click(box(order[2]!), { shiftKey: true });
    expect(screen.getByTestId("no-bucket-toolbar").textContent).toContain("3 selected");
    fireEvent.click(within(screen.getByTestId("no-bucket-toolbar")).getByRole("button", { name: "Create bucket" }));
    expect(p.onCreateBucket).toHaveBeenCalledTimes(1);
    expect(p.onCreateBucket.mock.calls[0]![0].map((i: Item) => i.id)).toEqual(order.slice(0, 3));
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByTestId("no-bucket-toolbar")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all emails without a bucket" }));
    expect(screen.getByTestId("no-bucket-toolbar").textContent).toContain("4 selected");
  });
});

describe("No bucket yet: source groups and suggestions", () => {
  const A = { sourceId: "s-gmail-lc" }, B = { sourceId: "s-gmail-pa" };
  const items = [
    mail("a1", "Ann", { ...A, receivedAt: NOW - 5000, title: "Contact | LiveCase | Hi" }), mail("a2", "Ann", { ...A, receivedAt: NOW - 4000, title: "Re: Contact | LiveCase | Yo" }),
    mail("b1", "Bo", { ...B, receivedAt: NOW - 1000, title: "Lunch" }), mail("b2", "Cy", { ...B, receivedAt: NOW - 9000, title: "Dinner" }),
  ];
  const state = withMail(items);
  const setup = () => {
    const onCreateBucket = vi.fn(), onOpenItem = vi.fn();
    render(<InflowCheck state={state} now={NOW} check={testCheck} onOpenItem={onOpenItem} onDecision={vi.fn()} onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} onCreateBucket={onCreateBucket} />);
    return { onCreateBucket, onOpenItem };
  };
  it("groupBySource: account label, newest group first, rows newest first", () => {
    const g = groupBySource(items, state.items.sources);
    expect(g.map(x => [x.sourceId, x.label])).toEqual([["s-gmail-pa", "you@pa.example"], ["s-gmail-lc", "you@livecase.example"]]);
    expect(g[0]!.items.map(i => i.id)).toEqual(["b1", "b2"]);
    expect(groupBySource(items, [])[0]!.label).toBe("s-gmail-pa");
  });
  it("renders a header per account; the group checkbox selects only that group; Next follows the visual order", () => {
    const { onOpenItem } = setup();
    const lc = screen.getByTestId("nb-group-s-gmail-lc"), pa = screen.getByTestId("nb-group-s-gmail-pa");
    expect(within(lc).getByText("you@livecase.example")).toBeTruthy();
    fireEvent.click(within(lc).getByRole("checkbox", { name: "Select all from you@livecase.example" }));
    expect(within(lc).getAllByRole("checkbox").every(c => (c as HTMLInputElement).checked)).toBe(true);
    expect(within(pa).getAllByRole("checkbox").some(c => (c as HTMLInputElement).checked)).toBe(false);
    expect(screen.getByTestId("no-bucket-toolbar").textContent).toContain("2 selected");
    expect((screen.getByRole("checkbox", { name: "Select all emails without a bucket" }) as HTMLInputElement).indeterminate).toBe(true);
    fireEvent.click(within(lc).getByRole("checkbox", { name: "Select all from you@livecase.example" }));
    expect(screen.queryByTestId("no-bucket-toolbar")).toBeNull();
    fireEvent.click(within(pa).getByText("Lunch"));
    expect(onOpenItem.mock.calls[0]![0].queue.slice(0, 2)).toEqual(["b1", "b2"]);
  });
  it("suggestion Select sets the selection; its Create bucket passes those emails", () => {
    const { onCreateBucket } = setup();
    const row = screen.getByTestId("nb-sugg-subject:contact");
    expect(row.textContent).toContain("2 emails");
    fireEvent.click(within(row).getByRole("button", { name: "Select" }));
    expect(screen.getByTestId("no-bucket-toolbar").textContent).toContain("2 selected");
    fireEvent.click(within(row).getByRole("button", { name: "Create bucket" }));
    expect(onCreateBucket.mock.calls[0]![0].map((i: Item) => i.id)).toEqual(["a2", "a1"]);
  });
  it("suggestBucketsFromItems: subject prefix and sender clusters, deduped, >= 2, max 5, largest first; none when nothing repeats", () => {
    const ms = [
      mail("1", "Ann", { title: "Contact | LiveCase | A" }), mail("2", "Ann", { title: "Fwd: Contact | LiveCase | B" }), mail("3", "Ann", { title: "Contact: C" }), mail("4", "Ann", { title: "Contact | D" }),
      mail("5", "Ann", { title: "NEW AUTHOR | LiveCase" }), mail("6", "Zed", { title: "Hello", from: { name: "Zed", email: "z@g.com" } }),
    ];
    const out = suggestBucketsFromItems(ms);
    expect(out.map(s => [s.key, s.itemIds.length])).toEqual([["from:ann@x.com", 5], ["subject:contact", 4]]);
    expect(out[1]!.itemIds).toEqual(["1", "2", "3", "4"]);
    expect(suggestBucketsFromItems([mail("1", "Ann", { title: "One" }), mail("6", "Zed", { title: "Two", from: { name: "Zed", email: "z@g.com" } })])).toEqual([]);
    const many = Array.from({ length: 14 }, (_, i) => mail(`m${i}`, `P${Math.floor(i / 2)}`, { title: `T${Math.floor(i / 2)} | x`, from: { name: "n", email: `p${Math.floor(i / 2)}@d${Math.floor(i / 2)}.com` } }));
    expect(suggestBucketsFromItems(many)).toHaveLength(5);
  });
});

describe("Create bucket", () => {
  const picked = [mail("u1", "Ann Lee"), mail("u2", "Ann Lee"), mail("u3", "Bo Park", { sourceId: "s-slack" })];
  const state = withMail(picked);
  it("suggestBucketName uses the most common sender", () => { expect(suggestBucketName(picked)).toBe("Ann Lee"); expect(suggestBucketName([])).toBe("New bucket"); });
  it("bucketFromItems prefills examples, the sources and the name", () => {
    const b = bucketFromItems(state, picked, 5);
    expect(b).toMatchObject({ id: "bkt-5", name: "Ann Lee", examples: { positive: ["u1", "u2", "u3"], negative: [] } });
    // A bucket belongs to exactly one inbox: the account of most of the picked emails.
    expect(b.sourceIds).toEqual(["s-gmail-lc"]);
    expect(isUntouchedBucket(b)).toBe(false);
  });
  it("create_bucket_from_items refuses emails from two inboxes (state unchanged, named error), and builds a one-inbox bucket for one", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = state.buckets.buckets.length;
    expect(reduce(state, { type: "create_bucket_from_items", itemIds: ["u1", "u3"], at: 8 })).toBe(state);
    expect(err).toHaveBeenCalledWith("scout.bucket.create_refused", expect.objectContaining({ reason: "selection spans several inboxes" }));
    err.mockRestore();
    const ok = reduce(state, { type: "create_bucket_from_items", itemIds: ["u1", "u2"], at: 9 });
    expect(ok.buckets.buckets).toHaveLength(before + 1);
    expect(ok.buckets.buckets.find(b => b.id === "bkt-9")!.sourceIds).toEqual(["s-gmail-lc"]);
  });
  it("conditions: shared sender address, else shared domain, plus a common subject phrase", () => {
    const gh = (id: string, email: string, title: string) => mail(id, "GitHub", { from: { name: "GitHub", email }, title });
    const same = [gh("g1", "noreply@github.com", "[app] Run failed: CI - main"), gh("g2", "noreply@github.com", "[web] Run failed: Deploy")];
    expect(conditionsFromItems(same, 3)).toEqual([
      { id: "c-3-1", field: "from", op: "is", value: "noreply@github.com" }, { id: "c-3-2", field: "subject_body", op: "mentions", value: "run failed" },
    ]);
    const domain = [gh("g1", "a@github.com", "Hello there"), gh("g2", "b@github.com", "Other thing")];
    expect(conditionsFromItems(domain, 3)).toEqual([{ id: "c-3-1", field: "from", op: "is_in", value: "@github.com" }]);
    expect(conditionsFromItems([gh("g1", "a@x.com", "One"), gh("g2", "b@y.com", "Two")], 3)).toEqual([]);
    expect(commonSubjectPhrase(["Your order has shipped", "Order update: has shipped"])).toBe("order");
    // The produced conditions really catch the picked mails (and not a different sender).
    const b = bucketFromItems(withMail(same), same, 3);
    expect(same.every(i => matchBucket(b, i, { items: testState.items }).matches)).toBe(true);
    expect(matchBucket(b, gh("g3", "x@other.com", "Run failed: CI"), { items: testState.items }).matches).toBe(false);
  });
  it("a bucket with no conditions matches nothing locally, even with examples", () => {
    const b = emptyBucket({ examples: { positive: ["u1"], negative: [] }, description: "x" });
    expect(matchBucket(b, mail("u1", "Ann"), { items: testState.items }).matches).toBe(false);
  });
  it("the triage prompt gives the agent each bucket's description and example senders/subjects", () => {
    const b = emptyBucket({ id: "b-ex", name: "Amazon", description: "Order mail", examples: { positive: ["k1"], negative: ["k2"] } });
    const p = buildTriagePrompt({ identities: [], buckets: [b], workspaces: [], projects: [], sources: [], since: 0, now: 1, outputPath: "/x.json",
      knownItems: [{ id: "k1", status: "new", from: "Amazon <ship@amazon.com>", title: "Your order has shipped" }, { id: "k2", status: "new", from: "Bo", title: "Hi" }] } as TriagePromptInput);
    expect(p).toContain('"description":"Order mail"');
    expect(p).toContain('"positive":[{"from":"Amazon <ship@amazon.com>","subject":"Your order has shipped"}]');
    expect(p).toContain('"negative":[{"from":"Bo","subject":"Hi"}]');
  });
  it("the reducer saves the bucket and the picked items now belong to it; others do not", () => {
    const next = reduce(withMail([...picked, mail("u9", "Zed")]), { type: "create_bucket_from_items", itemIds: ["u1", "u2"], at: 7 });
    expect(next.buckets.buckets.find(b => b.id === "bkt-7")?.examples?.positive).toEqual(["u1", "u2"]);
    const owner = (id: string) => next.items.items.find(i => i.id === id)!.ownerBucketId;
    expect([owner("u1"), owner("u2"), owner("u3"), owner("u9")]).toEqual(["bkt-7", "bkt-7", undefined, undefined]);
    expect(noBucketItems(next, testCheck).map(i => i.id).sort()).toEqual(["u3", "u9"]);
  });
  it("the drawer renders the bucket editor prefilled and offers Open bucket page", () => {
    const next = reduce(state, { type: "create_bucket_from_items", itemIds: ["u1", "u2"], at: 7 });
    const onOpen = vi.fn(), onClose = vi.fn();
    render(<CreateBucketDrawer state={next} bucketId="bkt-7" onChange={() => {}} onClose={onClose} onOpenBucketPage={onOpen} />);
    const drawer = screen.getByTestId("create-bucket-drawer");
    expect(within(drawer).getByTestId("rules-editor")).toBeTruthy();
    expect((within(drawer).getByLabelText("Bucket name") as HTMLInputElement).value).toBe("Ann Lee");
    // One read-only inbox line, no checkbox list.
    expect(within(drawer).getByTestId("bucket-inbox-line").textContent).toBe("Inbox: Gmail · LiveCase");
    expect(within(within(drawer).getByTestId("bucket-inboxes")).queryAllByRole("checkbox")).toHaveLength(0);
    expect(within(within(drawer).getByTestId("bucket-inboxes")).queryAllByRole("radio")).toHaveLength(0);
    expect(within(drawer).getByText("2 positive · 0 negative")).toBeTruthy();
    fireEvent.click(within(drawer).getByRole("button", { name: "Open bucket page" }));
    expect(onOpen).toHaveBeenCalledWith("bkt-7");
    fireEvent.click(within(drawer).getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });

  describe("drawer Save", () => {
    const open = (onChange: (b: import("../types").Bucket) => unknown = () => undefined) => {
      const next = reduce(state, { type: "create_bucket_from_items", itemIds: ["u1", "u2"], at: 7 });
      const onClose = vi.fn();
      render(<CreateBucketDrawer state={next} bucketId="bkt-7" onChange={onChange as never} onClose={onClose} onOpenBucketPage={vi.fn()} />);
      return { onClose, drawer: screen.getByTestId("create-bucket-drawer") };
    };
    it("Save commits the focused text field, waits for the write, shows Saved and closes", async () => {
      let release: (v: string | undefined) => void = () => {};
      const onChange = vi.fn(() => new Promise<string | undefined>(r => { release = r; }));
      const { onClose, drawer } = open(onChange);
      const name = within(drawer).getByLabelText("Bucket name") as HTMLInputElement;
      name.focus();
      fireEvent.input(name, { target: { value: "LiveCase" } });
      expect(within(drawer).getByTestId("save-status").textContent).toBe("Unsaved changes");
      fireEvent.click(within(drawer).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ name: "LiveCase" })));
      expect(within(drawer).getByTestId("save-status").textContent).toBe("Saving…");
      expect(onClose).not.toHaveBeenCalled();
      release(undefined);
      await waitFor(() => expect(onClose).toHaveBeenCalled());
    });
    it("a click on the dimmed page behind closes it (like x); a click inside the drawer does not", () => {
      const { onClose, drawer } = open();
      fireEvent.click(within(drawer).getByTestId("rules-editor"));
      fireEvent.click(within(drawer).getByLabelText("Bucket name"));
      fireEvent.mouseDown(document.body);
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("drawer-scrim"));
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    it("a click outside with unsaved typing asks first, exactly like x", () => {
      const { onClose, drawer } = open();
      fireEvent.input(within(drawer).getByLabelText("Bucket name"), { target: { value: "X" } });
      fireEvent.click(screen.getByTestId("drawer-scrim"));
      expect(screen.getByTestId("close-confirm")).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();
    });
    it("a bucket with no inbox yet gets a single-choice picker; choosing one saves exactly one inbox and does not close the drawer", async () => {
      const onChange = vi.fn();
      const created = reduce(state, { type: "create_bucket_from_items", itemIds: ["u1", "u2"], at: 7 });
      const unbound = { ...created, buckets: { ...created.buckets, buckets: created.buckets.buckets.map(b => (b.id === "bkt-7" ? { ...b, sourceIds: [] } : b)) } };
      const onClose = vi.fn();
      render(<CreateBucketDrawer state={unbound} bucketId="bkt-7" onChange={onChange as never} onClose={onClose} onOpenBucketPage={vi.fn()} />);
      const drawer = screen.getByTestId("create-bucket-drawer");
      expect(within(drawer).queryAllByRole("checkbox", { name: /Gmail|Slack/ })).toHaveLength(0);
      const user = userEvent.setup();
      await user.click(within(within(drawer).getByRole("radiogroup", { name: "Inbox for this bucket" })).getAllByRole("radio")[0]!);
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ sourceIds: [expect.any(String)] }));
      expect(onChange.mock.calls[0]![0].sourceIds).toHaveLength(1);
      expect(onClose).not.toHaveBeenCalled();
    });
    it("Examples and Activity are two tabs under the editor, Examples first and selected, and Activity switches the panel", async () => {
      const { drawer } = open();
      const tabs = within(drawer).getByTestId("bucket-tabs");
      const [ex, act] = within(tabs).getAllByRole("tab");
      expect(ex!.textContent).toBe("Examples"); expect(act!.textContent).toBe("Activity");
      expect(ex!.getAttribute("aria-selected")).toBe("true");
      expect(within(tabs).getByTestId("examples-panel")).toBeTruthy();
      expect(within(tabs).queryByTestId("run-log")).toBeNull();
      const user = userEvent.setup();
      await user.click(act!);
      expect(act!.getAttribute("aria-selected")).toBe("true");
      expect(within(tabs).getByTestId("examples-panel").hasAttribute("hidden")).toBe(true);
      expect(await within(tabs).findByTestId("run-log")).toBeTruthy();
    });
    it("Escape with a menu open closes only the menu, not the drawer", async () => {
      const { onClose, drawer } = open();
      const user = userEvent.setup();
      await user.click(within(drawer).getByRole("button", { name: "Add step" }));
      await screen.findByRole("menu");
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("menu")).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    });
    it("renaming in the drawer saves the new name; an empty name is blocked with a message and Save does not close", async () => {
      const onChange = vi.fn(() => undefined);
      const { onClose, drawer } = open(onChange);
      const name = within(drawer).getByLabelText("Bucket name") as HTMLInputElement;
      name.focus();
      fireEvent.input(name, { target: { value: "" } });
      fireEvent.change(name, { target: { value: "" } });
      fireEvent.click(within(drawer).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(within(drawer).getByTestId("name-required")).toBeTruthy());
      expect(onChange).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(within(drawer).getByTestId("save-status").textContent).toMatch(/empty/);
      name.focus();
      fireEvent.input(name, { target: { value: "Renamed" } });
      fireEvent.change(name, { target: { value: "Renamed" } });
      fireEvent.click(within(drawer).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ name: "Renamed" })));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
    });
    it("header buttons are icon buttons reachable by name", () => {
      const { drawer } = open();
      for (const n of ["Open bucket page", "Save", "Close"]) expect(within(drawer).getByRole("button", { name: n }).textContent).toBe("");
    });
    it("x with unsaved typing asks; Keep editing stays, Discard closes; clean close is immediate", () => {
      const { onClose, drawer } = open();
      fireEvent.click(within(drawer).getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledTimes(1);
      fireEvent.input(within(drawer).getByLabelText("Bucket name"), { target: { value: "X" } });
      fireEvent.click(within(drawer).getByRole("button", { name: "Close" }));
      const confirm = screen.getByTestId("close-confirm");
      fireEvent.click(within(confirm).getByRole("button", { name: "Keep editing" }));
      expect(screen.queryByTestId("close-confirm")).toBeNull();
      expect(onClose).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.click(within(screen.getByTestId("close-confirm")).getByRole("button", { name: "Discard" }));
      expect(onClose).toHaveBeenCalledTimes(2);
    });
    it("a failed save shows the reason and keeps the drawer open", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { onClose, drawer } = open(async () => "disk full");
      const name = within(drawer).getByLabelText("Bucket name") as HTMLInputElement;
      name.focus();
      fireEvent.input(name, { target: { value: "LiveCase" } });
      fireEvent.click(within(drawer).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(within(drawer).getByTestId("save-status").textContent).toContain("disk full"));
      expect(onClose).not.toHaveBeenCalled();
    });
  });
});

describe("NoBucketList classifier hint", () => {
  it("shows the best real bucket when it is at least 20% likely", () => {
    const cls = { model: "m", at: 1, bucketsRev: 1, choice: null, confidence: 0.3, refused: false };
    const items = [
      mail("h1", "Ann", { classifier: { ...cls, top: [{ bucketId: null, name: "Other", p: 0.5 }, { bucketId: "b1", name: "Invoices", p: 0.34 }] } }),
      mail("h2", "Bob", { classifier: { ...cls, top: [{ bucketId: "b1", name: "Invoices", p: 0.15 }] } }),
      mail("h3", "Cy"),
    ];
    render(<NoBucketList items={items} now={NOW} onOpenItem={() => {}} onCreateBucket={() => {}} />);
    expect(screen.getByTestId("nb-hint-h1").textContent).toContain("Invoices 34%?");
    expect(screen.queryByTestId("nb-hint-h2")).toBeNull();
    expect(screen.queryByTestId("nb-hint-h3")).toBeNull();
  });
});

describe("No bucket list entity decoding", () => {
  it("shows decoded text for an HTML-escaped snippet", () => {
    const items = [mail("e1", "Wise", { preview: "Your account for the world&#39;s money" })];
    render(<NoBucketList items={items} now={NOW} onOpenItem={() => {}} onCreateBucket={() => {}} />);
    expect(screen.getByText(/world's money/)).toBeTruthy();
    expect(screen.queryByText(/&#39;/)).toBeNull();
  });
});
