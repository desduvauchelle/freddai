import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
const openDialog = vi.hoisted(() => vi.fn());
const openPath = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => true }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath }));

import { cachedThreadText, sanitizeEmailHtml } from "./mail-api";
import { MailThread } from "./MailThread";
import { prefill } from "./MailComposer";

const ME = "owner@livecase.example";
const addr = (email: string, name?: string) => ({ name, email });
const msg = (id: string, over: Record<string, unknown> = {}) => ({
  id, thread_id: "t1", from: addr("steven@acme.com", "Steven Hyde"), to: [addr(ME, "Denis")], cc: [], bcc: [], date: Date.UTC(2026, 10, 3, 15, 0),
  subject: "Pilot", snippet: `snippet ${id}`, text: `body ${id}`, labels: ["INBOX", "UNREAD"], attachments: [], ...over,
});
const thread = (messages = [
  msg("m1", { snippet: "First snippet", text: "First body" }),
  msg("m2", { from: addr(ME, "Denis"), to: [addr("steven@acme.com", "Steven Hyde")], snippet: "Second snippet", text: "Second body" }),
  msg("m3", { cc: [addr("kim@acme.com", "Kim"), addr(ME)], to: [addr(ME), addr("lee@acme.com", "Lee")], reply_to: addr("replies@acme.com"), html: '<p>Hello <b>there</b></p><script>alert(1)</script><img src=x onerror="alert(2)">', attachments: [{ id: "a1", name: "staff-list.xlsx", mime: "application/xlsx", size: 20480 }], snippet: "Third snippet", text: "Third body" }),
]) => ({ thread_id: "t1", subject: "Pilot", messages });

function host(handlers: Record<string, (p: any) => unknown> = {}) {
  invoke.mockImplementation(async (cmd: string, args: { params: unknown }) => {
    if (handlers[cmd]) return handlers[cmd]!(args.params);
    if (cmd === "scout_mail_thread") return thread();
    if (cmd === "scout_mail_send") return { message_id: "sent1", thread_id: "t1" };
    if (cmd === "scout_mail_draft") return { draft_id: "d1" };
    if (cmd === "scout_mail_attachment") return { path: "/tmp/staff-list.xlsx" };
    throw new Error(`unexpected ${cmd}`);
  });
}
const renderThread = (props: Partial<Parameters<typeof MailThread>[0]> = {}) => render(<MailThread account={ME} threadId="t1" messageId="m3" itemId="item-1" {...props} />);
const calls = (cmd: string) => invoke.mock.calls.filter(c => c[0] === cmd).map(c => (c[1] as { params: any }).params);

beforeEach(() => { invoke.mockReset(); openDialog.mockReset(); openPath.mockReset(); host(); });
afterEach(cleanup);

describe("MailThread", () => {
  it("loads with the exact params, collapses older messages and expands the last", async () => {
    renderThread();
    expect(screen.getByLabelText("Email thread").getAttribute("aria-busy")).toBe("true");
    await screen.findByRole("heading", { name: /Pilot/ });
    expect(calls("scout_mail_thread")).toEqual([{ account: ME, thread_id: "t1", message_id: "m3" }]);
    expect(screen.getByText("Inbox")).toBeTruthy();
    expect(screen.queryByText("Unread")).toBeNull();
    expect(screen.getByText("First snippet")).toBeTruthy();
    expect(screen.queryByText("First body")).toBeNull();
    expect(screen.getByText(/to me, Lee, cc Kim, me/)).toBeTruthy();
    fireEvent.click(screen.getByText("First snippet"));
    expect(screen.getByText("First body")).toBeTruthy();
  });

  it("renders html in a sandboxed iframe without scripts or handlers", async () => {
    renderThread();
    const frame = (await screen.findByTitle("Message content")) as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("allow-same-origin allow-popups");
    const doc = frame.getAttribute("srcdoc")!;
    expect(doc).toContain('<base target="_blank">');
    expect(doc).toContain("Hello <b>there</b>");
    expect(doc).not.toMatch(/<script/i);
    expect(doc).not.toMatch(/onerror/i);
  });

  it("sanitizeEmailHtml strips script tags, handlers and javascript: urls", () => {
    const out = sanitizeEmailHtml('<a href="javascript:alert(1)" onclick=\'x()\'>a</a><script src=x></script><div onmouseover=foo()>b</div>');
    expect(out).not.toMatch(/script|onclick|onmouseover|javascript:/i);
  });

  it("shows full To/Cc/Bcc behind the details caret", async () => {
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Show details" }));
    const d = screen.getByLabelText("Message details");
    expect(within(d).getByText(/Lee <lee@acme.com>/)).toBeTruthy();
    expect(within(d).getByText(/Kim <kim@acme.com>/)).toBeTruthy();
  });

  it("populates cachedThreadText for the item", async () => {
    expect(cachedThreadText("item-cache")).toBeUndefined();
    renderThread({ itemId: "item-cache" });
    await screen.findByRole("heading", { name: /Pilot/ });
    const t = cachedThreadText("item-cache")!;
    expect(t).toContain("From Steven Hyde <steven@acme.com>");
    expect(t).toContain("First body");
    expect(t).toContain("Third body");
    expect(t).not.toContain("alert");
  });

  it("shows a thrown host error verbatim with Retry", async () => {
    let n = 0;
    host({ scout_mail_thread: () => { if (n++ === 0) throw "Gmail 403: insufficient scope gmail.readonly"; return thread(); } });
    renderThread();
    expect((await screen.findByRole("alert")).textContent).toBe("Gmail 403: insufficient scope gmail.readonly");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("heading", { name: /Pilot/ });
  });

  it("downloads an attachment through the host and opens it", async () => {
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Attachment staff-list.xlsx" }));
    await waitFor(() => expect(openPath).toHaveBeenCalledWith("/tmp/staff-list.xlsx"));
    expect(calls("scout_mail_attachment")).toEqual([{ account: ME, message_id: "m3", attachment_id: "a1", name: "staff-list.xlsx" }]);
  });

  it("shows an attachment error", async () => {
    host({ scout_mail_attachment: () => { throw "attachment expired"; } });
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Attachment staff-list.xlsx" }));
    expect((await screen.findByText("attachment expired")).getAttribute("role")).toBe("alert");
  });
});

describe("MailComposer", () => {
  const m = thread().messages[2]! as any;
  it("prefills reply, reply all and forward", () => {
    expect(prefill("reply", m, ME)).toEqual({ to: ["replies@acme.com"], cc: [], subject: "Re: Pilot" });
    expect(prefill("reply_all", m, ME)).toEqual({ to: ["replies@acme.com", "lee@acme.com"], cc: ["kim@acme.com"], subject: "Re: Pilot" });
    expect(prefill("forward", m, ME)).toEqual({ to: [], cc: [], subject: "Fwd: Pilot" });
    expect(prefill("reply", { ...m, reply_to: undefined, subject: "Re: Pilot" }, ME).to).toEqual(["steven@acme.com"]);
  });

  it("reply all composer shows the prefilled chips and revealed Cc", async () => {
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Reply all" }));
    const form = screen.getByRole("form", { name: "Reply all" });
    expect(within(form).getByLabelText("Remove lee@acme.com")).toBeTruthy();
    expect(within(form).getByLabelText("Remove kim@acme.com")).toBeTruthy();
    expect(within(form).getByLabelText("Subject").textContent).toBe("Re: Pilot");
  });

  it("chip input: Enter and comma commit, blur commits, Backspace removes, invalid is marked", async () => {
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Forward" }));
    const to = screen.getByLabelText("To");
    fireEvent.change(to, { target: { value: "a@x.com" } });
    fireEvent.keyDown(to, { key: "Enter" });
    fireEvent.change(to, { target: { value: "b@x.com" } });
    fireEvent.keyDown(to, { key: "," });
    fireEvent.change(to, { target: { value: "bad" } });
    fireEvent.blur(to);
    expect(screen.getByLabelText("Remove a@x.com")).toBeTruthy();
    expect(screen.getByLabelText("Remove b@x.com")).toBeTruthy();
    expect(screen.getByTitle("bad is not a valid address").className).toContain("mail-chip-bad");
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(to, { key: "Backspace" });
    expect(screen.queryByLabelText("Remove bad")).toBeNull();
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("Send calls scout_mail_send with exact params, closes, shows Sent and reloads", async () => {
    openDialog.mockResolvedValue(["/Users/d/a.pdf", "/Users/d/b.png"]);
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.click(screen.getByRole("button", { name: "Bcc" }));
    const bcc = screen.getByLabelText("Bcc");
    fireEvent.change(bcc, { target: { value: "boss@acme.com" } });
    fireEvent.keyDown(bcc, { key: "Enter" });
    fireEvent.change(screen.getByLabelText("Message body"), { target: { value: "Thanks!" } });
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));
    await screen.findByLabelText("Remove a.pdf");
    expect(openDialog).toHaveBeenCalledWith({ multiple: true });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("status");
    const [p] = calls("scout_mail_send");
    expect(p).toMatchObject({ account: ME, mode: "reply", thread_id: "t1", message_id: "m3", to: ["replies@acme.com"], cc: [], bcc: ["boss@acme.com"], subject: "Re: Pilot", body: "Thanks!", is_html: false, attachments: ["/Users/d/a.pdf", "/Users/d/b.png"] });
    expect(p.request_id).toMatch(/^scout-mail-/);
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.getByText("Sent")).toBeTruthy();
    await waitFor(() => expect(calls("scout_mail_thread")).toHaveLength(2));
  });

  it("Cmd+Enter sends", async () => {
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.keyDown(screen.getByLabelText("Message body"), { key: "Enter", metaKey: true });
    await waitFor(() => expect(calls("scout_mail_send")).toHaveLength(1));
  });

  it("a failed send shows the host error verbatim, stays open and retries with the same request_id", async () => {
    let n = 0;
    host({ scout_mail_send: () => { if (n++ === 0) throw "SMTP 550: mailbox unavailable"; return {}; } });
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toBe("SMTP 550: mailbox unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls("scout_mail_send")).toHaveLength(2));
    const [a, b] = calls("scout_mail_send");
    expect(a.request_id).toBe(b.request_id);
  });

  it("Save draft calls scout_mail_draft", async () => {
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByLabelText("Message body"), { target: { value: "wip" } });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText("Draft saved");
    expect(calls("scout_mail_draft")[0]).toMatchObject({ mode: "reply", to: ["replies@acme.com"], body: "wip", message_id: "m3" });
    expect(calls("scout_mail_send")).toHaveLength(0);
  });

  const PLAIN = "Sent as plain text: Apple Mail cannot send formatted mail from Scout.";
  it("shows the provider's plain-text warning after a send that was only queued (no message id)", async () => {
    host({ scout_mail_send: () => ({ message_id: null, thread_id: "t1", queued: true, warning: PLAIN }) });
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("status")).textContent).toBe(`Handed to Mail to send. ${PLAIN}`);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a send with no warning says just Sent, and a draft warning is shown next to Draft saved", async () => {
    host({ scout_mail_draft: () => ({ draft_id: "d1", warning: PLAIN }) });
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByLabelText("Message body"), { target: { value: "wip" } });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText(`Draft saved. ${PLAIN}`);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Sent");
  });

  it("forward has no attach or draft and Discard closes", async () => {
    renderThread();
    fireEvent.click(await screen.findByRole("button", { name: "Forward" }));
    expect(screen.queryByRole("button", { name: "Attach files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("replyRequest opens the reply composer", async () => {
    const { rerender } = renderThread({ replyRequest: 0 });
    await screen.findByRole("heading", { name: /Pilot/ });
    expect(screen.queryByRole("form")).toBeNull();
    rerender(<MailThread account={ME} threadId="t1" messageId="m3" itemId="item-1" replyRequest={1} />);
    expect(screen.getByRole("form", { name: "Reply" })).toBeTruthy();
  });
});
