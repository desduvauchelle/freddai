import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DaySummaries, type DaySummariesClient, type DaySummaryState } from "./DaySummaries";

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(cleanup);
beforeEach(() => window.localStorage.clear());

const now = new Date(2026, 4, 10, 15, 0); // Sun 10 May 2026, local
const base = (date: string, over: Partial<DaySummaryState> = {}): DaySummaryState => ({ date, summary: null, running: false, error: null, threads: 0, ...over });
const cached = (date: string): DaySummaryState => base(date, { threads: 3, summary: { date, markdown: "## Overall\n- Shipped login fix\n- Open: review pending\n\n## Project A\n- Fixed login", generated_at: new Date(2026, 4, 10, 9, 5).getTime(), provider: "codex", account: "a", model: "default", threads: 3 } });
function fake(states: Record<string, DaySummaryState>, generate?: DaySummariesClient["generate"]): DaySummariesClient {
  return { get: vi.fn(async d => states[d] ?? base(d)), generate: generate ?? vi.fn(async d => states[d]) };
}
const section = (label: string) => screen.getByRole("button", { name: new RegExp("^" + label) }).closest("section") as HTMLElement;

it("renders the three days and a cached summary with its provenance and no automatic generation", async () => {
  const client = fake({ "2026-05-10": cached("2026-05-10") });
  render(<DaySummaries client={client} now={now}/>);
  expect(await screen.findByText("Fixed login")).toBeTruthy();
  expect(screen.getByText("generated 09:05 by codex")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Today.*3 threads/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Yesterday/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Saturday|Friday|Sunday|Monday|Tuesday|Wednesday|Thursday/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Refresh summary for Today" })).toBeTruthy();
  expect(client.generate).not.toHaveBeenCalled();
});

it("generates on click and shows the returned summary", async () => {
  const states: Record<string, DaySummaryState> = { "2026-05-09": base("2026-05-09", { threads: 2 }) };
  const generate = vi.fn(async (d: string) => cached(d));
  render(<DaySummaries client={fake(states, generate)} now={now}/>);
  await userEvent.click(await screen.findByRole("button", { name: "Generate summary for Yesterday" }));
  expect(generate).toHaveBeenCalledWith("2026-05-09", false);
  await userEvent.click(screen.getByRole("button", { name: /^Yesterday/ }));
  await waitFor(() => expect(within(section("Yesterday")).getByText("Fixed login")).toBeTruthy());
});

it("shows the provider failure reason, not a silent empty state", async () => {
  const generate = vi.fn(async () => { throw new Error("codex request failed: auth expired"); });
  render(<DaySummaries client={fake({ "2026-05-10": base("2026-05-10", { threads: 1 }) }, generate)} now={now}/>);
  await userEvent.click(await screen.findByRole("button", { name: "Generate summary for Today" }));
  expect((await screen.findByRole("alert")).textContent).toContain("codex request failed: auth expired");
});

it("explains an outdated background host instead of a generic failure", async () => {
  const get = vi.fn(async () => { throw new Error("Unknown host command: day_summary"); });
  render(<DaySummaries client={{ get, generate: vi.fn() }} now={now}/>);
  const alerts = await screen.findAllByRole("alert");
  expect(alerts[0].textContent).toContain("background host is older than this app");
  expect(alerts[0].textContent).toContain("Unknown host command: day_summary");
});

it("shows a host-recorded error and marks days without threads as No activity", async () => {
  const err = { code: "provider_failed", reason: "claude request failed: timed out", at: 1 };
  render(<DaySummaries client={fake({ "2026-05-10": base("2026-05-10", { threads: 2, error: err }) })} now={now}/>);
  expect((await screen.findByRole("alert")).textContent).toContain("claude request failed: timed out (provider_failed)");
  await userEvent.click(screen.getByRole("button", { name: /^Yesterday/ }));
  expect(await within(section("Yesterday")).findByText("No activity")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Generate summary for Yesterday" })).toBeNull();
});

it("studio variant: titled like Stats, one card per day, open by default with a toggle", async () => {
  const client = fake({ "2026-05-10": cached("2026-05-10"), "2026-05-09": base("2026-05-09", { threads: 2 }) });
  const { container } = render(<DaySummaries client={client} now={now} variant="studio"/>);
  expect(container.querySelector(".home-section-title")?.textContent).toBe("Daily summaries");
  expect(await screen.findByText("Fixed login")).toBeTruthy();
  expect(container.querySelectorAll("section.day-summary--card").length).toBe(3);
  expect(screen.getByRole("button", { name: /^Today/ }).getAttribute("aria-expanded")).toBe("true");
  expect(await within(screen.getByRole("region", { name: "Yesterday" })).findByText(/Not generated/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Generate summary for Yesterday" })).toBeTruthy();
});

const rich = (date: string): DaySummaryState => base(date, { threads: 12, summary: { date, generated_at: new Date(2026, 4, 10, 9, 5).getTime(), provider: "codex", account: "a", model: "default", threads: 12,
  markdown: "## Overall\n- Big `win` today\n- Open: ship the thing\n\n## Alpha\n- Did A1\n- Did A2\n- Open: finish A3\n\n## Beta\n- Did B1\n- Open: finish B2" } });
const studioRender = (states: Record<string, DaySummaryState>) => render(<DaySummaries client={fake(states)} now={now} variant="studio"/>);
const today = () => within(screen.getByRole("region", { name: "Today" }));

it("structured body shows the four stat values and a progress label", async () => {
  studioRender({ "2026-05-10": rich("2026-05-10") });
  await today().findByText("Conversations");
  const values = Array.from(document.querySelectorAll("[data-date='2026-05-10'] .day-stat-value")).map(e => e.textContent);
  expect(values).toEqual(["12", "3", "2", "2"]);
  expect(today().getByRole("progressbar").getAttribute("aria-label")).toBe("3 of 5 items completed");
  expect(today().getByText("win").tagName).toBe("CODE");
});

it("project blocks are collapsed by default and open on click", async () => {
  studioRender({ "2026-05-10": rich("2026-05-10") });
  const head = await today().findByRole("button", { name: /^Alpha/ });
  expect(head.getAttribute("aria-expanded")).toBe("false");
  expect(today().queryByText("Did A1")).toBeNull();
  await userEvent.click(head);
  expect(head.getAttribute("aria-expanded")).toBe("true");
  expect(today().getByText("Did A1")).toBeTruthy();
  await userEvent.click(today().getByRole("button", { name: "Expand all" }));
  expect(today().getByText("Did B1")).toBeTruthy();
});

it("Still open groups items by project", async () => {
  studioRender({ "2026-05-10": rich("2026-05-10") });
  const head = await today().findByRole("button", { name: /^Still open/ });
  expect(head.getAttribute("aria-expanded")).toBe("true");
  const body = document.getElementById(head.getAttribute("aria-controls")!)!;
  expect(within(body).getByText("Alpha")).toBeTruthy();
  expect(within(body).getByText("Finish A3")).toBeTruthy();
  expect(within(body).getByText("Beta")).toBeTruthy();
  expect(within(body).getByText("Finish B2")).toBeTruthy();
});

it("collapsing the day card shows a recap line; Refresh does not toggle it", async () => {
  const generate = vi.fn(async (d: string) => rich(d));
  render(<DaySummaries client={fake({ "2026-05-10": rich("2026-05-10") }, generate)} now={now} variant="studio"/>);
  await today().findByText("Conversations");
  await userEvent.click(screen.getByRole("button", { name: "Refresh summary for Today" }));
  expect(generate).toHaveBeenCalled();
  const head = screen.getByRole("button", { name: /^Today/ });
  expect(head.getAttribute("aria-expanded")).toBe("true");
  await userEvent.click(head);
  expect(head.getAttribute("aria-expanded")).toBe("false");
  expect(head.textContent).toContain("3 done · 2 open · 2 projects");
  expect(today().queryByText("Conversations")).toBeNull();
});

it("unparseable markdown falls back to raw rendering with a warning", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const state = base("2026-05-10", { threads: 1, summary: { date: "2026-05-10", markdown: "Plain prose with no structure.", generated_at: 0, provider: "codex", account: "a", model: "d", threads: 1 } });
  studioRender({ "2026-05-10": state });
  expect(await today().findByText("Plain prose with no structure.")).toBeTruthy();
  expect(document.querySelector(".day-stats")).toBeNull();
  expect(warn).toHaveBeenCalledWith("day-summary: unstructured markdown, showing raw", { date: "2026-05-10" });
  warn.mockRestore();
});

it("toggle state persists across remounts via localStorage", async () => {
  const states = { "2026-05-10": rich("2026-05-10") };
  const first = studioRender(states);
  await userEvent.click(await today().findByRole("button", { name: /^Alpha/ }));
  await userEvent.click(screen.getByRole("button", { name: /^Yesterday/ }));
  first.unmount();
  studioRender(states);
  expect((await today().findByRole("button", { name: /^Alpha/ })).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("button", { name: /^Yesterday/ }).getAttribute("aria-expanded")).toBe("false");
});
