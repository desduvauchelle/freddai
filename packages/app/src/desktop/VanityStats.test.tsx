import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
afterEach(cleanup);
import { VanityStats, type StatsClient } from "./VanityStats";

it("switches the tile totals, comparison and message chart together", async () => {
  const client: StatsClient = {
    stats: async win => ({
      days: win.dates.map(() => ({ project_ids: ["p", "q"], threads_started: 1, owner_messages: 24, owner_words: 48, turns_completed: 2 })),
      hours_today: win.hourStarts.slice(1).map(() => 1),
      inferred_messages: 0, inferred_threads: 0, undated_owner_messages: 0, undated_threads: 0,
    }),
    };
  render(<VanityStats sessions={[]} client={client} />);
  const group = await screen.findByRole("group", { name: "Stats time range" });
  for (const [range, days, comparison] of [
    ["Yesterday", 1, "previous day"], ["Past week", 7, "previous week"],
    ["Past month", 30, "previous 30 days"], ["Today", 1, "yesterday"],
  ] as const) {
    const button = within(group).getByRole("button", { name: range });
    fireEvent.click(button);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByText(`same as ${comparison}`)).toHaveLength(5);
    expect(screen.getByText("Messages sent").previousElementSibling?.textContent).toBe(String(days * 24));
    expect(screen.getByText("Projects").previousElementSibling?.textContent).toBe("2");
    const chart = screen.getByRole("img", { name: `Your messages by ${days === 1 ? "hour" : "day"} · ${range}` });
    expect(chart.children).toHaveLength(days === 1 ? 24 : days);
  }
});

const mkClient = (usage: boolean): StatsClient => ({
  stats: async win => ({
    ...(usage ? { usageAvailable: true } : {}),
    days: win.dates.map(() => ({ project_ids: ["p"], threads_started: 1, owner_messages: 2, owner_words: 4, turns_completed: 1,
      ...(usage ? { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 9000, cache_write_tokens: 0, cost_usd: 0.42,
        models: [{ provider: "claude", model: "claude-opus-4-20251001", input_tokens: 1000, output_tokens: 500, cache_read_tokens: 9000, cache_write_tokens: 0, cost_usd: 0.42 }] } : {}) })),
    hours_today: win.hourStarts.slice(1).map(() => 0),
    inferred_messages: 0, inferred_threads: 0, undated_owner_messages: 0, undated_threads: 0,
  }),
});

it("renders token, cost tiles and the models line", async () => {
  render(<VanityStats sessions={[]} client={mkClient(true)} />);
  expect((await screen.findByText("Tokens sent")).previousElementSibling?.textContent).toBe("10K");
  expect(screen.getByText("Tokens generated").previousElementSibling?.textContent).toBe("500");
  expect(screen.getByText("API cost (est.)").previousElementSibling?.textContent).toBe("$0.42");
  expect(screen.getByText("Models").nextElementSibling?.textContent).toBe("claude-opus-4 100%");
});

it("hides the token tiles when the host sends no usage", async () => {
  render(<VanityStats sessions={[]} client={mkClient(false)} />);
  await screen.findByText("Messages sent");
  expect(screen.queryByText("Tokens sent")).toBeNull();
  expect(screen.queryByText("API cost (est.)")).toBeNull();
  expect(screen.queryByText("Models")).toBeNull();
});

it("only ever talks about messages, never commits", async () => {
  const { container } = render(<VanityStats sessions={[]} client={mkClient(false)} />);
  await screen.findByText("Messages sent");
  expect(screen.getByText("Messages · 26 weeks")).toBeTruthy();
  expect(container.textContent).not.toMatch(/commit/i);
  expect(screen.queryByRole("group", { name: "Grid source" })).toBeNull();
});

it("offers Past year and All time with monthly bars, real totals and no all-time delta", async () => {
  const client: StatsClient = {
    stats: async win => ({
      days: win.dates.map(() => ({ project_ids: ["p"], threads_started: 0, owner_messages: 0, owner_words: 0, turns_completed: 0 })),
      months: win.months.map((_, i) => ({ project_ids: ["p"], threads_started: i >= 100 ? 1 : 0, owner_messages: i >= 118 ? 10 : i >= 100 ? 1 : 0, owner_words: 0, turns_completed: 0 })),
      all_time: { project_ids: ["p"], threads_started: 50, owner_messages: 500, owner_words: 0, turns_completed: 0 },
      hours_today: win.hourStarts.slice(1).map(() => 0),
      inferred_messages: 0, inferred_threads: 0, undated_owner_messages: 5, undated_threads: 0,
    }),
  };
  render(<VanityStats sessions={[]} client={client} />);
  const group = await screen.findByRole("group", { name: "Stats time range" });
  fireEvent.click(within(group).getByRole("button", { name: "Past year" }));
  expect(screen.getByText("Messages sent").previousElementSibling?.textContent).toBe("30");
  expect(screen.getByText("Messages sent").nextElementSibling?.textContent).toMatch(/^\+22 vs previous year/);
  expect(screen.getByRole("img", { name: "Your messages by month · Past year" }).children).toHaveLength(12);
  fireEvent.click(within(group).getByRole("button", { name: "All time" }));
  expect(screen.getByText("Messages sent").previousElementSibling?.textContent).toBe("505");
  expect(screen.queryByText(/same as|vs previous/)).toBeNull();
  expect(screen.getByRole("img", { name: "Your messages by month · All time" }).children).toHaveLength(20);
});

it("disables the monthly ranges when the host sends no monthly stats", async () => {
  render(<VanityStats sessions={[]} client={mkClient(false)} />);
  const group = await screen.findByRole("group", { name: "Stats time range" });
  expect((within(group).getByRole("button", { name: "Past year" }) as HTMLButtonElement).disabled).toBe(true);
  expect((within(group).getByRole("button", { name: "All time" }) as HTMLButtonElement).disabled).toBe(true);
});
