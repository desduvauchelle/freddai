import { describe, expect, it, vi } from "vitest";
import { makeBoard, NOW } from "../boards/boards-test-utils";
import { buildWidgetSnapshot, createWidgetBoardsSyncer, summarizeBoardHtml, type BoardSummary } from "./widget-boards";

const BOARD_HTML = `<!doctype html><html><head><title>Pipeline</title><style>.x{color:red}</style><script>window.secret = "no"</script></head><body>
<h1>Pipeline</h1>
<button>Refresh</button>
<div class="grid">
  <div class="card"><div class="v">12</div><div class="l">Open leads</div></div>
  <div class="card"><span>Revenue</span><span>$4.2k</span></div>
  <div class="card"><div>87%</div><div>Close rate</div></div>
</div>
<p>Three deals need a reply today.</p>
<table><tr><th>Deal</th><th>Stage</th></tr><tr><td>Acme</td><td>Proposal</td></tr><tr><td>Globex</td><td>Won</td></tr></table>
<ul><li>Call Dana</li><li>Send quote to Initech</li><li>Call Dana</li></ul>
<div hidden>Hidden by attribute</div>
<div aria-hidden="true">Hidden by aria</div>
<div style="display: none">Hidden by style</div>
<svg><text>svg text</text></svg>
<nav>Home Boards</nav>
<input value="typed"><textarea>draft</textarea>
</body></html>`;

describe("summarizeBoardHtml", () => {
  const out = summarizeBoardHtml(BOARD_HTML, "Pipeline");
  it("finds stat tiles in either order", () => {
    expect(out.metrics).toEqual([
      { label: "Open leads", value: "12" },
      { label: "Revenue", value: "$4.2k" },
      { label: "Close rate", value: "87%" },
    ]);
  });
  it("keeps visible text as lines, with table rows joined and duplicates dropped", () => {
    expect(out.lines).toEqual(["Three deals need a reply today.", "Acme · Proposal", "Globex · Won", "Call Dana", "Send quote to Initech"]);
  });
  it("leaves out metric text, the title, chrome, hidden elements and scripts", () => {
    const all = out.lines.join("\n");
    for (const bad of ["Open leads", "$4.2k", "Pipeline", "Refresh", "Hidden", "svg text", "secret", "color:red", "typed", "draft", "Home Boards"]) expect(all).not.toContain(bad);
  });
  it("truncates long lines to 140 characters and keeps 12 lines", () => {
    const long = "word ".repeat(80);
    const many = Array.from({ length: 30 }, (_, i) => `<p>Line number ${i}</p>`).join("");
    const r = summarizeBoardHtml(`<body><p>${long}</p>${many}</body>`, "T");
    expect(r.lines).toHaveLength(12);
    expect(r.lines[0]!.length).toBe(140);
    expect(r.lines[0]!.endsWith("…")).toBe(true);
  });
  it("caps metrics at 4 and returns empty arrays for empty html", () => {
    const tiles = Array.from({ length: 6 }, (_, i) => `<div><b>${i + 1}</b><i>Label ${i}</i></div>`).join("");
    expect(summarizeBoardHtml(`<body>${tiles}</body>`, "T").metrics).toHaveLength(4);
    expect(summarizeBoardHtml("", "T")).toEqual({ metrics: [], lines: [] });
    expect(summarizeBoardHtml("   ", "T")).toEqual({ metrics: [], lines: [] });
  });
  it("never throws: a parser failure logs a named warning", () => {
    const log = vi.fn();
    const original = globalThis.DOMParser;
    globalThis.DOMParser = class { parseFromString(): never { throw new Error("boom"); } } as unknown as typeof DOMParser;
    try { expect(summarizeBoardHtml("<p>x</p>", "T", log)).toEqual({ metrics: [], lines: [] }); } finally { globalThis.DOMParser = original; }
    expect(log).toHaveBeenCalledWith("widget_boards.summary_parse_failed", expect.objectContaining({ error: "boom" }));
  });
});

describe("summarizeBoardHtml: board kit patterns", () => {
  const lines = (html: string, title = "T") => summarizeBoardHtml(`<body>${html}</body>`, title).lines;
  it("drops freshness, bare dates, counts and tab / nav chrome", () => {
    const r = lines(`<header><span>Updated Dec 15, 08:32 PT</span></header><p>Last refreshed 3 days ago</p><p>As of Monday</p><p>Dec 4 – Dec 11, 2026 · refreshed Dec 11</p><p>08:32 PT</p><span class="badge">12</span>
      <div class="tabs-list" role="tablist"><button class="tabs-trigger">Funnels</button></div><div role="toolbar">Filters</div><footer>Footer text</footer><p>Real content here</p>`);
    expect(r).toEqual(["Real content here"]);
  });
  it("keeps the real part of a line that also carries a freshness segment", () => {
    expect(lines(`<p>3 wins this week · updated Dec 11</p>`)).toEqual(["3 wins this week"]);
  });
  it("skips hidden elements: attribute, bare Tailwind class, display none, aria-hidden, closed details", () => {
    const r = lines(`<p>Shown</p><div class="hidden">H1</div><div class="p-2 hidden md:block">H2</div><div hidden>H3</div><div style="display:none">H4</div><div aria-hidden="true">H5</div><details><summary>H6</summary><p>H7</p></details><div class="md:hidden">Mobile only</div>`);
    expect(r).toEqual(["Shown", "Mobile only"]);
  });
  it("reads only the first tab panel by default, or the marked active one", () => {
    const tabs = (active: string) => `<div class="tabs"><div class="tabs-list" role="tablist"><button class="tabs-trigger" data-value="a"${active === "a" ? ' data-state="active"' : ""}>A</button><button class="tabs-trigger" data-value="b"${active === "b" ? ' data-state="active"' : ""}>B</button></div>
      <div class="tabs-content" data-value="a"><p>Panel A text</p></div><div class="tabs-content" data-value="b"><p>Panel B text</p></div></div>`;
    expect(lines(tabs(""))).toEqual(["Panel A text"]);
    expect(lines(tabs("b"))).toEqual(["Panel B text"]);
    expect(lines(`<div role="tabpanel"><p>One</p></div><div role="tabpanel" hidden><p>Two</p></div>`)).toEqual(["One"]);
  });
  it("merges a section heading into its first item, and drops a heading with no items", () => {
    expect(lines(`<h2>Follow-ups</h2><ul><li>Call Dana back</li><li>Send quote</li></ul><h2>Empty section</h2>`)).toEqual(["Follow-ups: Call Dana back", "Send quote"]);
    expect(lines(`<div class="card"><div class="card-title">Moves:</div><ol><li>Ship the fix</li></ol></div>`)).toEqual(["Moves: Ship the fix"]);
  });
  it("keeps the page h1 headline unless it just repeats the board title", () => {
    expect(lines(`<h1>Weekly Recap · Acme</h1><h1>Where today is best spent</h1><p>x1</p>`, "Weekly Recap")).toEqual(["Where today is best spent", "x1"]);
  });
  it("joins a row of inline stats and appends badges and drops link chrome", () => {
    expect(lines(`<p class="stats"><span>102 in sequence</span><span>1 won</span><span>99 lost</span></p>`)).toEqual(["102 in sequence · 1 won · 99 lost"]);
    expect(lines(`<ul><li>Old blog addresses fixed on the live site <a href="#">thread</a> <a href="#">thread</a></li><li>Menu links reach home <span class="tag">commits only</span></li></ul>`))
      .toEqual(["Old blog addresses fixed on the live site", "Menu links reach home · commits only"]);
    expect(lines(`<div class="top"><strong>Dana Smith</strong><a href="#">Open contact ↗</a><time>Due Dec 14</time></div>`)).toEqual(["Dana Smith · Due Dec 14"]);
  });
  it("skips table header rows and empty cells", () => {
    expect(lines(`<table><thead><tr><th>Name</th><th>Stage</th></tr></thead><tbody><tr><td>Acme</td><td></td><td>Won</td></tr></tbody></table>`)).toEqual(["Acme · Won"]);
  });
  it("finds stat tiles one wrapper deep, dt/dd pairs and Label: value grids", () => {
    const tiles = summarizeBoardHtml(`<body><div class="grid"><div class="card"><div class="card-content"><p class="text-xs text-muted-foreground">Open leads</p><p class="text-3xl font-bold">12</p></div></div>
      <dl><dt>Close rate</dt><dd>87%</dd></dl>
      <div class="kv"><span>Won: 5</span><span>Lost: 2</span></div></div><p>Some sentence: 5 things happened.</p></body>`, "T");
    expect(tiles.metrics).toEqual([{ label: "Open leads", value: "12" }, { label: "Close rate", value: "87%" }, { label: "Won", value: "5" }, { label: "Lost", value: "2" }]);
    expect(tiles.lines).toEqual(["Some sentence: 5 things happened."]);
  });
  it("returns nothing for a board rendered by JS from an embedded JSON blob, and for an all-hidden app shell", () => {
    expect(summarizeBoardHtml(`<body><script type="application/json" id="d">{"a":1}</script><h1>Status</h1><div class="card"><h2>Priorities</h2><ol></ol></div></body>`, "T")).toEqual({ metrics: [], lines: [] });
    expect(summarizeBoardHtml(`<body><div id="home" hidden><p>Songs</p></div><div id="editor" hidden><p>Editor</p></div><script>x()</script></body>`, "T")).toEqual({ metrics: [], lines: [] });
  });
});

describe("buildWidgetSnapshot", () => {
  const summaries = new Map<string, BoardSummary>([["a", { hash: "h", metrics: [{ label: "L", value: "1" }], lines: ["x".repeat(200)] }]]);
  const boards = [
    makeBoard({ id: "old", title: "Old", updatedAt: NOW - 5000 }),
    makeBoard({ id: "new", title: "New", updatedAt: NOW - 1000 }),
    makeBoard({ id: "pin", title: "Pinned", updatedAt: NOW - 9000, dashboard: { size: "small", pinnedAt: "2026-01-01T00:00:00Z" } }),
    makeBoard({ id: "gone", title: "Archived", archived: true }),
    makeBoard({ id: "a", title: "A", scope: { kind: "project", id: "p" }, scopeLabel: "Acme project", status: "failed", statusDetail: { reason: "Mac asleep" }, description: " ", checkedAt: 0 }),
  ];
  const snap = buildWidgetSnapshot(boards, summaries, "scope-1", NOW);
  it("excludes archived, puts pinned first, then newest", () => {
    expect(snap.boards.map(b => b.id)).toEqual(["pin", "new", "old", "a"]);
  });
  it("carries the contract fields", () => {
    expect(snap).toMatchObject({ version: 1, scope: "scope-1", syncedAt: NOW });
    const a = snap.boards.find(b => b.id === "a")!;
    expect(a).toMatchObject({ scopeLabel: "Acme project", status: "failed", statusDetail: "Mac asleep", description: null, checkedAt: null, pinned: false, metrics: [{ label: "L", value: "1" }] });
    expect(a.lines[0]!.length).toBe(140);
    const pin = snap.boards.find(b => b.id === "pin")!;
    expect(pin).toMatchObject({ pinned: true, scopeLabel: null, updatedAt: NOW - 9000, metrics: [], lines: [] });
  });
});

describe("createWidgetBoardsSyncer", () => {
  const html = '<body><div><b>5</b><i>Open items</i></div><p>Hello board</p></body>';
  const make = (get = vi.fn(async (id: string) => { await new Promise(r => setTimeout(r, 5)); return { board: makeBoard({ id, hash: "h2" }), html }; })) => {
    const write = vi.fn(async (_: string) => undefined);
    const log = vi.fn();
    let t = NOW;
    const s = createWidgetBoardsSyncer({ client: { get } as never, write, log, getScope: () => "sc", now: () => t, sleep: async () => {}, debounceMs: 1 });
    return { s, write, log, get, advance: (ms: number) => { t += ms; } };
  };
  const settle = () => new Promise(r => setTimeout(r, 20));

  it("writes meta-only first, then summaries; fetches without marking boards viewed", async () => {
    const { s, write, get } = make();
    s.update([makeBoard({ id: "b1" })], NOW);
    await settle();
    expect(write.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(write.mock.calls[0]![0]).boards[0].lines).toEqual([]);
    const last = JSON.parse(write.mock.calls.at(-1)![0]);
    expect(last.boards[0]).toMatchObject({ metrics: [{ label: "Open items", value: "5" }], lines: ["Hello board"] });
    expect(get).toHaveBeenCalledWith("b1", { viewed: false });
    s.dispose();
  });
  it("does not rewrite unchanged content until syncedAt advances 5 minutes", async () => {
    const { s, write } = make();
    s.update([makeBoard({ id: "b1" })], NOW); await settle();
    const n = write.mock.calls.length;
    s.update([makeBoard({ id: "b1" })], NOW + 60_000); await settle();
    expect(write.mock.calls.length).toBe(n);
    s.update([makeBoard({ id: "b1" })], NOW + 5 * 60_000); await settle();
    expect(write.mock.calls.length).toBe(n + 1);
    s.dispose();
  });
  it("logs a named warning with the board id when a fetch fails, and writes empty summaries", async () => {
    const get = vi.fn(async () => { throw new Error("offline"); });
    const { s, write, log } = make(get as never);
    s.update([makeBoard({ id: "bad" })], NOW); await settle();
    expect(log).toHaveBeenCalledWith("widget_boards.summary_fetch_failed", { board: "bad", error: "offline" });
    expect(JSON.parse(write.mock.calls.at(-1)![0]).boards[0].lines).toEqual([]);
    s.dispose();
  });
  it("logs write failures once", async () => {
    const write = vi.fn(async () => { throw new Error("App Group container unavailable"); });
    const log = vi.fn();
    const s = createWidgetBoardsSyncer({ client: { get: vi.fn(async () => ({ board: makeBoard(), html })) } as never, write, log, getScope: () => "", sleep: async () => {}, debounceMs: 1 });
    s.update([makeBoard()], NOW); await settle();
    expect(log.mock.calls.filter(c => c[0] === "widget_boards.write_failed")).toHaveLength(1);
    s.dispose();
  });
});
