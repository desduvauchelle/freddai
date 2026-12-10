import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Proposal } from "./api";
vi.mock("./api", () => ({ commanderApi: {} }));
import { WaitingCard } from "./WaitingCard";
import { describeWaiting, type WaitingContext } from "./describeWaiting";

afterEach(cleanup);
const base: Proposal = { id: "p1", tool: "freddai_start_task", summary: "start a task in Alpha: Reply to Sam", project: "alpha", arguments: { prompt: "Reply" }, status: "pending", result: null, error: null, thread: null, created_at: "2026-11-07T10:00:00Z", decided_at: null };
const ctx: WaitingContext = { threadsById: {}, projectsById: { alpha: { name: "Alpha" } }, todosById: {}, commanderName: "Chief" };
const source = { kind: "email" as const, account: "me@example.com", from: "Sam <sam@acme.test>", subject: "<b>Quote</b> **needed**", date: "2026-11-07T09:00:00Z", message_id: "m", thread_id: "t", reason: "Sam asks for a quote by Friday." };

it("describeWaiting adds emailSource only for email-sourced proposals and leaves the rest untouched", () => {
  const plain = describeWaiting({ type: "proposal", proposal: base }, ctx);
  expect("emailSource" in plain).toBe(false);
  const withSource = describeWaiting({ type: "proposal", proposal: { ...base, source } }, ctx);
  expect(withSource.emailSource).toEqual({ from: source.from, subject: source.subject, account: source.account, date: source.date, reason: source.reason });
  const { emailSource: _ignored, ...rest } = withSource;
  expect(rest).toEqual(plain);
});
it("WaitingCard shows sender, subject, account and reason as plain text", () => {
  const { container } = render(<WaitingCard item={{ type: "proposal", proposal: { ...base, source } }} ctx={ctx} />);
  expect(screen.getByText("From an email")).toBeTruthy();
  const line = screen.getByText(/Sam <sam@acme\.test>/);
  expect(line.textContent).toContain("<b>Quote</b> **needed**");
  expect(line.textContent).toContain("to me@example.com");
  expect(container.querySelector("b")).toBeNull();
  expect(screen.getByText("Why suggested")).toBeTruthy();
  expect(screen.getByText("Sam asks for a quote by Friday.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Yes, start it" })).toBeTruthy();
});
it("WaitingCard has no email rows without a source", () => {
  render(<WaitingCard item={{ type: "proposal", proposal: base }} ctx={ctx} />);
  expect(screen.queryByText("From an email")).toBeNull();
  expect(screen.queryByText("Why suggested")).toBeNull();
});
