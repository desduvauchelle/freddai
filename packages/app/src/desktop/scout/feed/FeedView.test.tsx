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
const api = (pages: Array<{ entries: FeedEntry[]; nextBefore?: string } | Error>): FeedApi => {
  let i = 0;
  return { list: vi.fn(async () => { const p = pages[Math.min(i++, pages.length - 1)]!; if (p instanceof Error) throw p; return p; }) };
};
const show = (a: FeedApi, over: Partial<Parameters<typeof FeedView>[0]> = {}) => render(<FeedView api={a} now={NOW} onOpenEntry={vi.fn()} onOpenRules={vi.fn()} {...over} />);

describe("FeedView", () => {
  it("renders posts with sender, domain, bucket chip, summary and highlights under a date divider", async () => {
    show(api([{ entries: [mk("a", 3_600_000, "news"), mk("b", 86_400_000, "bank")] }]));
    const post = await screen.findByTestId("feed-post-a");
    expect(post.textContent).toContain("Ann Lee");
    expect(post.textContent).toContain("acme.example");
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
});
