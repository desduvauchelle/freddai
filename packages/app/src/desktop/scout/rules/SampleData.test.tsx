import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExamplesColumn, archivedAccountsFor } from "./ExamplesColumn";
import { bucket, emailItem, slackItem, source } from "../item/test-items";
import type { ArchivedPage, ArchivedRow } from "../inflow/archived";
import type { Bucket, Source } from "../types";

class RO { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal("ResizeObserver", RO);
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const second: Source = { ...source, id: "src-gmail-2", account: "me@other.com", label: "Gmail · Other" };
const row = (n: number, account = "owner@livecase.example"): ArchivedRow => ({ messageId: `a${n}`, threadId: `t${n}`, account, from: `Ann ${n} <ann${n}@x.com>`, subject: `Old receipt ${n}`, snippet: `snippet ${n}`, date: Date.parse("2026-01-02") + n });

function Harness({ initial, items = [emailItem, slackItem], sources = [source, second], list, onSync, syncing, onChange }: { initial: Bucket; items?: typeof emailItem[]; sources?: Source[]; list?: (q: { accounts?: string[]; pageToken?: string }) => Promise<ArchivedPage>; onSync?: () => void; syncing?: boolean; onChange?: (b: Bucket) => void }) {
  const [b, setB] = useState(initial);
  return <ExamplesColumn roomy bucket={b} items={items} sources={sources} listArchived={list} onSync={onSync} syncing={syncing} onChange={n => { setB(n); onChange?.(n); }} />;
}

describe("Sample data (roomy examples)", () => {
  it("lists the inbox mail with counts on every sub-tab and a marking control on each row", async () => {
    const onChange = vi.fn();
    render(<Harness initial={bucket} onChange={onChange} />);
    expect(screen.getByRole("tab", { name: "All 2" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Positive 0" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Negative 0" })).toBeTruthy();
    expect(screen.getByRole("tablist")).toBeTruthy();
    expect(screen.getByTestId(`example-row-${emailItem.id}`).textContent).toContain("Steven Hyde");
    fireEvent.click(screen.getByRole("button", { name: /Mark positive: Steven Hyde/ }));
    expect(onChange.mock.calls[0]![0].examples.positive).toEqual([emailItem.id]);
    expect(screen.getByRole("button", { name: /Mark positive: Steven Hyde/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /Mark negative: Steven Hyde/ }));
    expect(onChange.mock.calls[1]![0].examples).toEqual({ positive: [], negative: [emailItem.id] });
    fireEvent.click(screen.getByRole("button", { name: /Mark negative: Steven Hyde/ }));
    expect(onChange.mock.calls[2]![0].examples).toEqual({ positive: [], negative: [] });
  });

  it("keeps checkbox selection and the bulk Mark positive / Mark negative actions", () => {
    const onChange = vi.fn();
    render(<Harness initial={bucket} onChange={onChange} />);
    fireEvent.click(screen.getByRole("checkbox", { name: /Select Steven Hyde/ }));
    expect(screen.getByText("1 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark positive" }));
    expect(onChange.mock.calls[0]![0].examples).toEqual({ positive: [emailItem.id], negative: [] });
  });

  it("says why there is nothing, and offers a sync, when no mail has been synced from the inboxes", () => {
    const onSync = vi.fn();
    render(<Harness initial={bucket} items={[]} onSync={onSync} />);
    expect(screen.getByTestId("examples-empty").textContent).toContain("No mail has been synced from this inbox yet.");
    expect(screen.queryByText("No recent items.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it("disables the sync button while a sync runs and explains a bucket with no inbox", () => {
    render(<Harness initial={bucket} items={[]} onSync={vi.fn()} syncing />);
    expect((screen.getByRole("button", { name: /Syncing/ }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    render(<Harness initial={{ ...bucket, sourceIds: [] }} items={[]} onSync={vi.fn()} />);
    expect(screen.getByTestId("examples-empty").textContent).toContain("no inbox yet");
    expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
  });

  it("scopes archived mail to the Gmail accounts of the bucket's inboxes", () => {
    expect(archivedAccountsFor({ ...bucket, sourceIds: [source.id] }, [source, second])).toEqual(["owner@livecase.example"]);
    // One inbox per bucket: a stale second id is never searched.
    expect(archivedAccountsFor({ ...bucket, sourceIds: [source.id, second.id] }, [source, second])).toEqual(["owner@livecase.example"]);
    expect(archivedAccountsFor({ ...bucket, sourceIds: [] }, [source, second])).toBeUndefined();
    expect(archivedAccountsFor({ ...bucket, sourceIds: ["x"] }, [source, second])).toEqual([]);
  });

  it("Show archived loads archived mail for the bucket's accounts, paginates with the page token and can mark one positive", async () => {
    const user = userEvent.setup();
    const list = vi.fn(async (q: { accounts?: string[]; pageToken?: string }): Promise<ArchivedPage> => q.pageToken ? { rows: [row(3)] } : { rows: [row(1), row(2)], nextPageToken: "p2" });
    const onChange = vi.fn();
    render(<Harness initial={{ ...bucket, sourceIds: [source.id] }} list={list} onChange={onChange} />);
    expect(list).not.toHaveBeenCalled();
    await user.click(screen.getByRole("switch", { name: "Show archived" }));
    expect(await screen.findByTestId("archived-row-a1")).toBeTruthy();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ accounts: ["owner@livecase.example"], pageToken: undefined }));
    expect(screen.getByTestId("archived-row-a2")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Load more archived mail" }));
    expect(await screen.findByTestId("archived-row-a3")).toBeTruthy();
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ pageToken: "p2" }));
    expect(screen.queryByRole("button", { name: "Load more archived mail" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /Mark positive: Ann 1/ }));
    expect(onChange.mock.calls.at(-1)![0].examples.archived[0]).toEqual(expect.objectContaining({ messageId: "a1", account: "owner@livecase.example", subject: "Old receipt 1" }));
    // Archived mail is also in the Positive tab and the inbox rows stay on top.
    expect(screen.getByRole("tab", { name: "Positive 1" })).toBeTruthy();
    await user.click(screen.getByRole("switch", { name: "Show archived" }));
    expect(screen.queryByTestId("archived-row-a1")).toBeNull();
  });

  it("shows a loading state while archived mail loads", async () => {
    let done!: (p: ArchivedPage) => void;
    const list = vi.fn(() => new Promise<ArchivedPage>(r => { done = r; }));
    render(<Harness initial={bucket} list={list} />);
    fireEvent.click(screen.getByRole("switch", { name: "Show archived" }));
    expect((await screen.findByRole("status")).textContent).toContain("Loading archived mail");
    done({ rows: [row(1)] });
    expect(await screen.findByTestId("archived-row-a1")).toBeTruthy();
    expect(screen.queryByText(/Loading archived mail/)).toBeNull();
  });

  it("shows a failure loudly with a Retry that tries again", async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error("gmail 403")).mockResolvedValueOnce({ rows: [row(1)] } as ArchivedPage);
    render(<Harness initial={bucket} list={list} />);
    fireEvent.click(screen.getByRole("switch", { name: "Show archived" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load archived mail: gmail 403");
    expect(console.error).toHaveBeenCalled();
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("archived-row-a1")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reports an account the host could not read, next to the rows that did load", async () => {
    const list = vi.fn(async (): Promise<ArchivedPage> => ({ rows: [row(1)], errors: [{ account: "me@other.com", message: "token expired" }] }));
    render(<Harness initial={{ ...bucket, sourceIds: [source.id, second.id] }} list={list} />);
    fireEvent.click(screen.getByRole("switch", { name: "Show archived" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not read archived mail for me@other.com: token expired"));
    expect(screen.getByTestId("archived-row-a1")).toBeTruthy();
  });

  it("does not offer archived mail for an inbox that is not Gmail", () => {
    const slack: Source = { ...source, id: "src-slack", kind: "slack", account: "ws" };
    render(<Harness initial={{ ...bucket, sourceIds: [slack.id] }} sources={[slack]} list={vi.fn()} />);
    expect((screen.getByRole("switch", { name: "Show archived" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("archived-unavailable").textContent).toContain("only available for Gmail");
  });
});
