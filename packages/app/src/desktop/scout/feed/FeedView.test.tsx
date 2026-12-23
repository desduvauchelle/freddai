// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedView } from "./FeedView";
import type { FeedApi } from "./feed-api";
import type { FeedEntry } from "./feed-model";

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const NOW = new Date(2026, 10, 18, 15, 0).getTime();
const mk = (id: string, ago: number, bucketId: string, over: Partial<FeedEntry> = {}): FeedEntry => ({
  id, itemId: `i-${id}`, account: "a@x.example", threadId: `t-${id}`, messageId: `m-${id}`, bucketId, bucketName: bucketId === "bank" ? "Bank" : "News", fromName: "Ann Lee", fromEmail: "ann@acme.example",
  subject: `Subject ${id}`, summary: `Summary ${id}`, highlights: ["Due Friday"], receivedAt: new Date(NOW - ago).toISOString(), createdAt: new Date(NOW - ago).toISOString(), ...over,
});
const api = (pages: Array<{ entries: FeedEntry[]; nextBefore?: string; unread?: number } | Error>): FeedApi => {
  let i = 0;
  return { list: vi.fn(async () => { const p = pages[Math.min(i++, pages.length - 1)]!; if (p instanceof Error) throw p; return p; }), markRead: vi.fn(async () => ({ marked: 1 })) };
};
const show = (a: FeedApi, over: Partial<Parameters<typeof FeedView>[0]> = {}) => render(<FeedView api={a} now={NOW} onOpenEntry={vi.fn()} onOpenRules={vi.fn()} {...over} />);

describe("FeedView", () => {
  it("renders posts with sender, bucket, headline-or-subject, summary and a capped chip under a date divider", async () => {
    show(api([{ entries: [mk("a", 3_600_000, "news"), mk("b", 86_400_000, "bank")] }]));
    const post = await screen.findByTestId("feed-post-a");
    expect(post.textContent).toContain("Ann Lee");
    expect(post.textContent).toContain("1h");
    expect(post.textContent).toContain("Summary a");
    expect(post.textContent).toContain("Due Friday");
    expect(screen.getByRole("region", { name: "Today" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Yesterday" })).toBeTruthy();
  });

  it("filters by bucket with chips that only exist for buckets with entries", async () => {
    show(api([{ entries: [mk("a", 3_600_000, "news"), mk("b", 7_200_000, "bank")] }]));
    await screen.findByTestId("feed-post-a");
    const group = within(screen.getByRole("group", { name: "Filter by bucket" }));
    fireEvent.click(group.getByRole("button", { name: "Bank" }));
    expect(screen.queryByTestId("feed-post-a")).toBeNull();
    expect(screen.getByTestId("feed-post-b")).toBeTruthy();
    fireEvent.click(group.getByRole("button", { name: "All" }));
    expect(screen.getByTestId("feed-post-a")).toBeTruthy();
  });

  it("shows a failed summary as a visible warning, never hiding the post", async () => {
    show(api([{ entries: [mk("a", 3_600_000, "news", { summary: "Snippet text", error: "model timed out" })] }]));
    const post = await screen.findByTestId("feed-post-a");
    expect(within(post).getByRole("alert").textContent).toBe("Summary failed: model timed out");
    expect(post.textContent).toContain("Snippet text");
  });

  it("clicking a post opens that email", async () => {
    const onOpenEntry = vi.fn(); const e = mk("a", 3_600_000, "news");
    show(api([{ entries: [e] }]), { onOpenEntry });
    fireEvent.click(await screen.findByTestId("feed-post-a"));
    expect(onOpenEntry).toHaveBeenCalledWith(e);
    expect(screen.getByTestId("feed-post-a").tagName).toBe("BUTTON");
  });

  it("empty state points to the Rules view", async () => {
    const onOpenRules = vi.fn();
    show(api([{ entries: [] }]), { onOpenRules });
    expect(await screen.findByText("Add a Feed step to a bucket to see emails here.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Buckets" }));
    expect(onOpenRules).toHaveBeenCalled();
  });

  it("a load error is shown with Retry, and Retry refetches", async () => {
    const a = api([new Error("host down"), { entries: [mk("a", 3_600_000, "news")] }]);
    show(a);
    expect((await screen.findByTestId("feed-load-error")).textContent).toContain("host down");
    expect(screen.queryByTestId("feed-empty")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByTestId("feed-post-a");
    expect(screen.queryByTestId("feed-load-error")).toBeNull();
  });

  it("loads older pages through nextBefore when the sentinel scrolls into view", async () => {
    let fire: (hits: Array<{ isIntersecting: boolean }>) => void = () => {};
    vi.stubGlobal("IntersectionObserver", class { constructor(cb: typeof fire) { fire = cb; } observe() {} disconnect() {} });
    const a = api([{ entries: [mk("a", 3_600_000, "news")], nextBefore: "cursor-1" }, { entries: [mk("z", 5 * 86_400_000, "news")] }]);
    show(a);
    await screen.findByTestId("feed-post-a");
    fire([{ isIntersecting: true }]);
    await screen.findByTestId("feed-post-z");
    expect(a.list).toHaveBeenLastCalledWith(expect.objectContaining({ before: "cursor-1" }));
    await waitFor(() => expect(screen.queryByTestId("feed-sentinel")).toBeNull());
    vi.unstubAllGlobals();
  });

  it("sample entries render without calling the host", async () => {
    const a = api([{ entries: [] }]);
    show(a, { sampleEntries: [mk("s", 3_600_000, "news")] });
    expect(screen.getByTestId("feed-post-s")).toBeTruthy();
    expect(a.list).not.toHaveBeenCalled();
  });

  it("leads with the headline, shows at most two short chips and never the restating ones", async () => {
    const e = mk("a", 3_600_000, "news", { headline: "Build failed on main", highlights: ["Company: recursive-solutions-ai (GitHub org)", "Project: freddai", "Run link: https://github.com/x/y/actions/runs/1", "lint job", "3m 12s", "third"], link: { label: "View run", url: "https://github.com/x/y/actions/runs/1" } });
    show(api([{ entries: [e] }]));
    const post = await screen.findByTestId("feed-post-a");
    expect(within(post).getByTestId("feed-title").textContent).toContain("Build failed on main");
    expect(post.textContent).not.toContain("Company:");
    expect(post.textContent).not.toContain("https://");
    const chips = post.querySelectorAll(".fd-hl");
    expect([...chips].map(c => c.textContent)).toEqual(["lint job", "3m 12s"]);
    const link = screen.getByRole("link", { name: "View run" });
    expect(link.getAttribute("href")).toBe("https://github.com/x/y/actions/runs/1");
    expect(post.contains(link)).toBe(false); // a link button never nests inside the open-email button
  });

  it("shows what was ordered, its price, status and arrival date, and hides a zero or missing total", async () => {
    const order = { status: "delivered" as const, items: [{ name: "Anker 7-in-1 USB-C hub", qty: 1, price: 29.99 }, { name: "Lens cleaning kit", qty: 2 }], total: 46.99, currency: "USD", orderNumber: "113-1", arrival: "2026-12-11" };
    const zero = { status: "ordered" as const, items: [], total: 0, currency: "USD", orderNumber: "111-2" };
    show(api([{ entries: [mk("o", 3_600_000, "ship", { subject: "Delivered 1 item: Camera Accessories", order }), mk("z", 7_200_000, "ship", { subject: "Ordered 1 item: Personal Care", order: zero })] }]));
    const o = await screen.findByTestId("feed-post-o");
    expect(o.textContent).toContain("Anker 7-in-1 USB-C hub");
    expect(o.textContent).toContain("$29.99");
    expect(o.textContent).toContain("2 × Lens cleaning kit");
    expect(o.textContent).toContain("Delivered");
    expect(o.textContent).toContain("Dec 11");
    expect(o.textContent).toContain("Total $46.99");
    const z = screen.getByTestId("feed-post-z");
    expect(z.textContent).toContain("1 item · Personal Care");
    expect(z.textContent).toContain("Ordered");
    expect(z.textContent).not.toMatch(/0\.00|Total/);
  });

  it("unread posts are bold with a dot; opening one marks it read on the host", async () => {
    const onOpenEntry = vi.fn(); const a = api([{ entries: [mk("a", 3_600_000, "news"), mk("b", 7_200_000, "news", { read: true })] }]);
    show(a, { onOpenEntry });
    const post = await screen.findByTestId("feed-post-a");
    expect(within(post).getByTestId("feed-unread-dot")).toBeTruthy();
    expect(within(screen.getByTestId("feed-post-b")).queryByTestId("feed-unread-dot")).toBeNull();
    fireEvent.click(post);
    expect(onOpenEntry).toHaveBeenCalled();
    expect(a.markRead).toHaveBeenCalledWith({ ids: ["a"] });
    await waitFor(() => expect(within(screen.getByTestId("feed-post-a")).queryByTestId("feed-unread-dot")).toBeNull());
  });

  it("Mark all as read is scoped to the active bucket filter and reports the unread count", async () => {
    const onUnreadChange = vi.fn();
    const a = api([{ entries: [mk("a", 3_600_000, "news"), mk("b", 7_200_000, "bank"), mk("c", 8_000_000, "bank")], unread: 3 }]);
    show(a, { onUnreadChange });
    await screen.findByTestId("feed-post-a");
    expect(onUnreadChange).toHaveBeenLastCalledWith(3);
    fireEvent.click(within(screen.getByRole("group", { name: "Filter by bucket" })).getByRole("button", { name: "Bank" }));
    fireEvent.click(screen.getByTestId("feed-mark-all-read"));
    expect(a.markRead).toHaveBeenCalledWith({ bucketId: "bank" });
    await waitFor(() => expect(within(screen.getByTestId("feed-post-b")).queryByTestId("feed-unread-dot")).toBeNull());
    expect(onUnreadChange).toHaveBeenLastCalledWith(1);
    fireEvent.click(within(screen.getByRole("group", { name: "Filter by bucket" })).getByRole("button", { name: "All" }));
    expect(within(screen.getByTestId("feed-post-a")).getByTestId("feed-unread-dot")).toBeTruthy();
    expect((screen.getByTestId("feed-mark-all-read") as HTMLButtonElement).textContent).toContain("(1)");
  });

  it("a failed mark-read puts the dot back and says so", async () => {
    const a = api([{ entries: [mk("a", 3_600_000, "news")] }]);
    (a.markRead as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("disk full"));
    show(a);
    fireEvent.click(await screen.findByTestId("feed-post-a"));
    expect((await screen.findByTestId("feed-read-error")).textContent).toContain("disk full");
    expect(within(screen.getByTestId("feed-post-a")).getByTestId("feed-unread-dot")).toBeTruthy();
  });
});
