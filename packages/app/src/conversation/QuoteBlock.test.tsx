// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { ThreadTranscript } from "./ThreadTranscript";
import { QuoteChip } from "./QuoteBlock";
import { buildQuote, quoteExcerpt, replyQuote, useQuoteDrafts } from "./quote";
import { setVoiceLogSink } from "./voiceLog";
import { VOICE_CALL_SUFFIX } from "./voiceCallMarkup";
import type { Message } from "../desktop/types";

const q = (id: string, author = "user", excerpt = "Original words") => ({ id, author, excerpt });
const scrollIntoView = vi.fn();

function setPointer(coarse: boolean) {
  window.matchMedia = ((query: string) => ({ matches: query.includes("pointer: coarse") ? coarse : false, media: query, addEventListener() {}, removeEventListener() {} })) as never;
}
class TestPointerEvent extends MouseEvent {
  pointerType: string; isPrimary: boolean;
  constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerType = init.pointerType ?? "mouse"; this.isPrimary = init.isPrimary ?? true; }
}
beforeEach(() => {
  scrollIntoView.mockReset();
  Element.prototype.scrollIntoView = scrollIntoView;
  (window as unknown as { PointerEvent: unknown }).PointerEvent = TestPointerEvent;
  setPointer(false);
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("quote helpers", () => {
  it("collapses whitespace, strips markdown markers and caps at 280 characters", () => {
    expect(quoteExcerpt("  Hello\n\n **bold**   [link](http://x)  ")).toBe("Hello bold link");
    const long = quoteExcerpt("word ".repeat(200));
    expect(Array.from(long).length).toBeLessThanOrEqual(280);
    expect(long.endsWith("…")).toBe(true);
    expect(buildQuote({ id: "phone:1", role: "assistant", text: "Hi\nthere" })).toEqual({ id: "phone:1", author: "assistant", excerpt: "Hi there" });
  });
});

const TAG = "<voice-call>Live voice call. Use Freddy for any spoken self-reference by name.</voice-call>";
const quoteButton = () => screen.getByRole("button", { name: /full message from/ });
const noRawTags = () => expect(document.body.textContent).not.toContain("<voice-call");

describe("reply quote selection", () => {
  const u = (id: string): Message => ({ id, role: "user", text: id });
  it("keeps only the last quote that has text after sanitising", () => {
    const quote = replyQuote({ quotes: [q("a", "user", "First"), q("b", "user", "Second"), q("c", "user", `${TAG}`)] }, [u("z")]);
    expect(quote?.id).toBe("b");
  });
  it("drops the stale voice-call quote and keeps the relevant one (the real stacked case)", () => {
    const stale = q("voice", "user", `Tell the iPhone thread I am back ${TAG}`);
    const quote = replyQuote({ quotes: [stale, q("faq", "user", "No FAQ please")] }, [u("voice"), { id: "x", role: "assistant", text: "" }]);
    expect(quote).toEqual(q("faq", "user", "No FAQ please"));
    expect(replyQuote({ quotes: [stale] })?.excerpt).toBe("Tell the iPhone thread I am back");
  });
  it("drops quotes that are only instructions, and replies without quotes", () => {
    expect(replyQuote({ quotes: [q("a", "user", TAG), q("b", "user", "<voice-ca"), q("c", "user", "   ")] })).toBeNull();
    expect(replyQuote({})).toBeNull();
  });
  it("hides a quote of the nearest preceding user message only while no assistant text lies between", () => {
    const tool = { id: "t", role: "tool", text: "Bash ls" };
    const said = { id: "a", role: "assistant", text: "On it, here is the answer" };
    expect(replyQuote({ quotes: [q("m1")] }, [u("m1"), tool])).toBeNull();
    expect(replyQuote({ quotes: [q("m1")] }, [u("m1"), { id: "e", role: "assistant", text: "  " }, tool])).toBeNull();
    expect(replyQuote({ quotes: [q("m1")] }, [u("m1"), tool, said])?.id).toBe("m1");
    expect(replyQuote({ quotes: [q("m1")] }, [u("m1"), u("m2")])?.id).toBe("m1");
  });
  it("never leaves instructions in a new excerpt", () => {
    expect(buildQuote({ id: "1", role: "user", text: `Hello there${VOICE_CALL_SUFFIX}` }).excerpt).toBe("Hello there");
    expect(quoteExcerpt("Hello <voice-call>Live voi")).toBe("Hello");
  });
});

describe("QuoteBlock in the transcript", () => {
  const history: Message[] = [
    { id: "old", role: "user", text: `The long original with every detail.${"\n\n" + TAG}` },
    { id: "mid", role: "assistant", text: "Something in between" },
    { id: "u2", role: "user", text: "Newer question" },
    { id: "mid2", role: "assistant", text: "Answer" },
  ];
  const reply = (quotes = [q("old", "user", "The long original…")]): Message => ({ id: "r", role: "assistant", text: "Reply text", quotes });

  it("renders one compact button before the text, labelled with the author, and nothing without quotes", () => {
    const { container, rerender } = render(<ThreadTranscript agentName="Claude" messages={[...history, reply([q("old", "assistant", "First thing"), q("mid", "user", "Second thing")])]} />);
    const blocks = screen.getAllByRole("button", { name: /full message from/ });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].getAttribute("aria-label")).toBe("Show full message from You");
    expect(blocks[0].textContent).toContain("Second thing");
    expect(blocks[0].compareDocumentPosition(screen.getByText("Reply text")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    rerender(<ThreadTranscript messages={[{ id: "1", role: "user", text: "Plain" }]} />);
    expect(container.querySelector(".quote-block")).toBeNull();
    rerender(<ThreadTranscript messages={[{ id: "1", role: "user", text: "x", quotes: [q("a", "assistant")] }]} />);
    expect(screen.getByRole("button", { name: "Show full message from Assistant" })).toBeTruthy();
  });

  it("renders one quote for a concurrent reply with three stored quotes", () => {
    render(<ThreadTranscript messages={[...history, reply([q("old"), q("u2"), q("mid", "user", "Mid")])]} />);
    expect(screen.getAllByRole("button", { name: /full message from/ })).toHaveLength(1);
  });

  it("hides the quote when the original is directly above (tool rows between) and shows it once an assistant message sits between", () => {
    const { rerender } = render(<ThreadTranscript messages={[{ id: "u", role: "user", text: "Asked" }, { id: "t", role: "tool", text: "Bash ls" }, { id: "a", role: "assistant", text: "Done", quotes: [q("u", "user", "Asked")] }]} />);
    expect(screen.queryByRole("button", { name: /full message from/ })).toBeNull();
    rerender(<ThreadTranscript messages={[{ id: "u", role: "user", text: "Asked" }, { id: "a0", role: "assistant", text: "Working on it" }, { id: "t", role: "tool", text: "Bash ls" }, { id: "a", role: "assistant", text: "Done", quotes: [q("u", "user", "Asked")] }]} />);
    expect(screen.getAllByRole("button", { name: /full message from/ })).toHaveLength(1);
  });

  it.each(["comfortable", "compact"] as const)("Master Chief keeps only earlier request quotes in %s", density => {
    const rows: Message[] = [
      { id: "u", role: "user", text: "Review the brief" },
      { id: "a", role: "assistant", text: "Started the review." },
      { id: "tool", role: "tool", text: "Checking" },
      { id: "notice", role: "notice", text: "Call ended" },
      { id: "wake", role: "user", origin: "host", text: "Task complete" },
      { id: "commander-wake-1", role: "user", text: "Legacy notice" },
    ];
    const report = { id: "report", role: "assistant", text: "Reviewed", quotes: [q("u", "user", "Review the brief")] };
    const { rerender } = render(<ThreadTranscript masterChief density={density} messages={[...rows, report]} />);
    expect(screen.queryByRole("button", { name: /full message from/ })).toBeNull();
    rerender(<ThreadTranscript masterChief density={density} messages={[...rows, { id: "u2", role: "user", text: "Check dates" }, report]} />);
    expect(quoteButton().textContent).toContain("Review the brief");
  });

  it("puts data-message-id on every message including pending, with a quote on the pending bubble", () => {
    const { container } = render(<ThreadTranscript messages={[{ id: "phone:abc", role: "user", text: "Hi" }, { id: "u9", role: "user", text: "Later" }]} pending={[{ id: "p1", text: "Sending", quotes: [q("phone:abc")] }]} />);
    expect(container.querySelector('[data-message-id="phone:abc"]')).toBeTruthy();
    expect(container.querySelector('[data-message-id="p1"] .quote-block')).toBeTruthy();
  });

  it("expands inline by click with aria-expanded/aria-controls and collapses again", () => {
    const { container } = render(<ThreadTranscript messages={[...history, reply()]} />);
    const button = quoteButton();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("Hide full message from You");
    const region = container.querySelector(`[id="${button.getAttribute("aria-controls")}"]`)!;
    expect(region.textContent).toBe("The long original with every detail.");
    noRawTags();
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect((region as HTMLElement).hidden).toBe(true);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("is a native button: Enter and Space (default click) toggle, focus stays put", () => {
    render(<ThreadTranscript messages={[...history, reply()]} />);
    const button = quoteButton();
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
  });

  it("announces a user scroll before changing size so pin-to-bottom lets go, and calls onJumpStart", () => {
    const onJumpStart = vi.fn();
    const { container } = render(<div id="viewport"><ThreadTranscript messages={[...history, reply()]} onJumpStart={onJumpStart} /></div>);
    const seen = vi.fn();
    container.querySelector("#viewport")!.addEventListener("freddai:user-scroll", seen);
    fireEvent.click(quoteButton());
    expect(seen).toHaveBeenCalledTimes(1);
    expect(onJumpStart).toHaveBeenCalledTimes(1);
  });

  it("keeps the button where it was by adjusting the scroll container when layout moves it", () => {
    const calls: number[] = [];
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (!this.classList.contains("quote-block")) return { top: 0 } as DOMRect;
      calls.push(1);
      // First read (before the change) 300; every later read (after layout) 340.
      return { top: calls.length === 1 ? 300 : 340 } as DOMRect;
    });
    const { container } = render(<div id="viewport" style={{ overflowY: "auto" }}><ThreadTranscript messages={[...history, reply()]} /></div>);
    const viewport = container.querySelector<HTMLElement>("#viewport")!;
    Object.defineProperty(viewport, "scrollHeight", { value: 2000 }); Object.defineProperty(viewport, "clientHeight", { value: 500 });
    viewport.scrollTop = 100;
    calls.length = 0;
    fireEvent.click(quoteButton());
    expect(viewport.scrollTop).toBe(140);
    vi.restoreAllMocks();
  });

  it("shows the excerpt unclamped, then the full text, when the original must be fetched", async () => {
    let resolve!: (v: { found: true; text: string }) => void;
    const fetchMessage = vi.fn(() => new Promise<{ found: true; text: string }>(r => { resolve = r; }));
    render(<ThreadTranscript threadId="t1" fetchMessage={fetchMessage} messages={[{ id: "u2", role: "user", text: "Newer" }, { id: "x", role: "assistant", text: "A" }, reply([q("gone", "user", "The stored excerpt…")])]} />);
    fireEvent.click(quoteButton());
    await waitFor(() => expect(fetchMessage).toHaveBeenCalledWith("gone"));
    expect(screen.getByRole("status").textContent).toBe("Loading full message…");
    expect(document.querySelector(".quote-block-full")!.textContent).toBe("The stored excerpt…");
    await act(async () => { resolve({ found: true, text: `Whole original text${TAG}` }); });
    expect(document.querySelector(".quote-block-full")!.textContent).toBe("Whole original text");
    expect(screen.queryByRole("status")).toBeNull();
    noRawTags();
    // Cached: collapsing and expanding again does not fetch twice.
    fireEvent.click(quoteButton()); fireEvent.click(quoteButton());
    expect(fetchMessage).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".quote-block-full")!.textContent).toBe("Whole original text");
  });

  it("found:false keeps the excerpt with a quiet note and never says Original not available", async () => {
    const fetchMessage = vi.fn(async () => ({ found: false as const }));
    render(<ThreadTranscript fetchMessage={fetchMessage} messages={[reply([q("gone", "user", "Only this survives")])]} />);
    fireEvent.click(quoteButton());
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Only this excerpt is available"));
    expect(document.querySelector(".quote-block-full")!.textContent).toBe("Only this survives");
    expect(document.body.textContent).not.toContain("Original not available");
  });

  it("without fetchMessage keeps the excerpt with the same note", () => {
    render(<ThreadTranscript messages={[reply([q("gone", "user", "Only this survives")])]} />);
    fireEvent.click(quoteButton());
    expect(screen.getByRole("status").textContent).toBe("Only this excerpt is available");
    expect(document.querySelector(".quote-block-full")!.textContent).toBe("Only this survives");
  });

  it("a rejected fetch keeps the excerpt, logs quote_original_fetch_failed, and retries on the next expand", async () => {
    const lines: string[] = [];
    setVoiceLogSink(line => lines.push(line));
    vi.spyOn(console, "info").mockImplementation(() => {});
    const fetchMessage = vi.fn().mockRejectedValueOnce(new Error("host down")).mockResolvedValueOnce({ found: true, text: "Recovered original" });
    render(<ThreadTranscript threadId="thr-9" fetchMessage={fetchMessage} messages={[reply([q("gone", "user", "Stored excerpt")])]} />);
    fireEvent.click(quoteButton());
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Couldn’t load the full message"));
    expect(document.querySelector(".quote-block-full")!.textContent).toBe("Stored excerpt");
    expect(lines.some(l => l.includes("quote_original_fetch_failed") && l.includes('"thread":"thr-9"') && l.includes('"quote":"gone"') && l.includes("host down"))).toBe(true);
    fireEvent.click(quoteButton()); fireEvent.click(quoteButton());
    await waitFor(() => expect(document.querySelector(".quote-block-full")!.textContent).toBe("Recovered original"));
    expect(fetchMessage).toHaveBeenCalledTimes(2);
    setVoiceLogSink(null);
  });

  it("never renders a raw voice-call tag in a stored excerpt: terminated, unterminated or cut", () => {
    for (const excerpt of [`Real words ${TAG}`, "Real words <voice-call>Live voi…", "Real words <voice-ca…", "Real words <voice-call>"]) {
      const { unmount } = render(<ThreadTranscript messages={[reply([q("gone", "user", excerpt)])]} />);
      expect(quoteButton().textContent).toContain("Real words");
      noRawTags();
      fireEvent.click(quoteButton());
      noRawTags();
      unmount();
    }
  });
});

describe("message actions", () => {
  const messages: Message[] = [
    { id: "m1", role: "user", text: "Question" },
    { id: "m2", role: "assistant", text: "The **answer**" },
    { id: "t1", role: "tool", text: "Bash ls" },
  ];

  it("right-click opens a menu: Quote calls onQuote with the message", async () => {
    const onQuote = vi.fn();
    render(<ThreadTranscript messages={messages} onQuote={onQuote} />);
    fireEvent.contextMenu(screen.getByLabelText("Assistant message"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Quote" }));
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ id: "m2", role: "assistant" }));
  });

  it("right-click Copy writes the message text and confirms", async () => {
    render(<ThreadTranscript messages={messages} onQuote={vi.fn()} />);
    fireEvent.contextMenu(screen.getByLabelText("Your message"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("Question"));
    expect((await screen.findByText("Copied")).getAttribute("role")).toBe("status");
  });

  it("copies the selection instead when text is selected inside the message", async () => {
    render(<ThreadTranscript messages={messages} onQuote={vi.fn()} />);
    const article = screen.getByLabelText("Your message");
    const range = document.createRange(); range.selectNodeContents(article.querySelector(".native-message")!);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    fireEvent.contextMenu(article);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("Question"));
  });

  it("reports a failed copy loudly", async () => {
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("denied"));
    render(<ThreadTranscript messages={messages} onQuote={vi.fn()} />);
    fireEvent.contextMenu(screen.getByLabelText("Your message"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy" }));
    expect((await screen.findByRole("alert")).textContent).toContain("denied");
  });

  it("has a context menu for user and assistant messages only", async () => {
    const onQuote = vi.fn();
    const { container } = render(<ThreadTranscript messages={messages} onQuote={onQuote} pending={[{ id: "p", text: "Sending", sending: true }]} />);
    expect(container.querySelectorAll(".message-actions")).toHaveLength(0);
    expect(container.querySelectorAll("article[data-message-actions]")).toHaveLength(2);
    fireEvent.contextMenu(screen.getByLabelText("Your message", { selector: '[data-message-id="m1"]' }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Quote" }));
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ id: "m1" }));
    expect(container.querySelector('[data-message-id="p"] .message-actions')).toBeNull();
    expect(container.querySelector("details.tool-activity .message-actions")).toBeNull();
  });

  it("offers no actions on an optimistic message and none without onQuote", () => {
    const { container, rerender } = render(<ThreadTranscript messages={[{ id: "x", role: "user", text: "Hi", delivery: "Sending…" }]} onQuote={vi.fn()} />);
    expect(container.querySelector(".message-actions")).toBeNull();
    rerender(<ThreadTranscript messages={messages} />);
    expect(container.querySelector(".message-actions")).toBeNull();
    fireEvent.contextMenu(screen.getByLabelText("Your message"));
    expect(screen.queryByRole("menuitem")).toBeNull();
  });

  describe("touch long-press", () => {
    const press = (el: Element, init: PointerEventInit = {}) => fireEvent.pointerDown(el, { pointerType: "touch", isPrimary: true, clientX: 10, clientY: 10, ...init });
    beforeEach(() => { setPointer(true); vi.useFakeTimers(); });

    it("opens Quote / Copy after ~450 ms and Quote reports the message", () => {
      const onQuote = vi.fn();
      render(<ThreadTranscript density="compact" messages={messages} onQuote={onQuote} />);
      expect(document.querySelector(".message-actions")).toBeNull();
      press(screen.getByLabelText("Assistant message"));
      act(() => { vi.advanceTimersByTime(449); });
      expect(screen.queryByRole("button", { name: "Quote" })).toBeNull();
      act(() => { vi.advanceTimersByTime(2); });
      fireEvent.click(screen.getByRole("button", { name: "Quote" }));
      expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ id: "m2" }));
      expect(screen.queryByRole("button", { name: "Quote" })).toBeNull();
    });

    it("copies from the sheet", async () => {
      vi.useRealTimers();
      render(<ThreadTranscript density="compact" messages={messages} onQuote={vi.fn()} />);
      press(screen.getByLabelText("Your message"));
      await new Promise(r => setTimeout(r, 520));
      fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
      await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("Question"));
    });

    it("is cancelled by movement over 10 px, release, a scroll, or a second finger", () => {
      render(<ThreadTranscript density="compact" messages={messages} onQuote={vi.fn()} />);
      const el = screen.getByLabelText("Your message");
      const opened = () => !!screen.queryByRole("button", { name: "Quote" });
      press(el); fireEvent.pointerMove(el, { pointerType: "touch", clientX: 10, clientY: 22 });
      act(() => { vi.advanceTimersByTime(600); }); expect(opened()).toBe(false);
      press(el); fireEvent.pointerMove(el, { pointerType: "touch", clientX: 13, clientY: 12 });
      act(() => { vi.advanceTimersByTime(200); }); fireEvent.pointerUp(el, { pointerType: "touch" });
      act(() => { vi.advanceTimersByTime(600); }); expect(opened()).toBe(false);
      press(el); act(() => { vi.advanceTimersByTime(200); }); fireEvent.scroll(document);
      act(() => { vi.advanceTimersByTime(600); }); expect(opened()).toBe(false);
      press(el); press(el, { isPrimary: false });
      act(() => { vi.advanceTimersByTime(600); }); expect(opened()).toBe(false);
    });

    it("ignores presses on links and tool/pending messages", () => {
      render(<ThreadTranscript density="compact" messages={[{ id: "m", role: "assistant", text: "See [docs](https://example.com)" }, messages[2]]} onQuote={vi.fn()} pending={[{ id: "p", text: "Sending" }]} />);
      press(screen.getByRole("link", { name: "docs" }));
      act(() => { vi.advanceTimersByTime(600); });
      expect(screen.queryByRole("button", { name: "Quote" })).toBeNull();
      press(document.querySelector('[data-message-id="p"]')!);
      act(() => { vi.advanceTimersByTime(600); });
      expect(screen.queryByRole("button", { name: "Quote" })).toBeNull();
    });
  });
});

describe("QuoteChip and quote drafts", () => {
  function Harness({ onSend }: { onSend: (quote: unknown) => void }) {
    const drafts = useQuoteDrafts();
    const quote = drafts.quotes["t1"];
    return <>
      <ThreadTranscript messages={[{ id: "m2", role: "assistant", text: "The answer" }]} agentName="Claude" onQuote={m => drafts.set("t1", buildQuote(m))} />
      {quote && <QuoteChip quote={quote} agentName="Claude" onDismiss={() => drafts.clear("t1")} />}
      <button onClick={() => { onSend(quote); drafts.clear("t1"); }}>send</button>
      <button onClick={() => drafts.restore("t1", { id: "m2", author: "assistant", excerpt: "The answer" })}>restore</button>
    </>;
  }
  const quoteViaMenu = async () => { fireEvent.contextMenu(screen.getByLabelText("Assistant message")); fireEvent.click(await screen.findByRole("menuitem", { name: "Quote" })); };
  it("shows after quoting, dismisses, and is handed to the send then cleared", async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    await quoteViaMenu();
    expect(screen.getByRole("group", { name: "Quoting Claude" }).textContent).toContain("The answer");
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    expect(screen.queryByRole("group", { name: /Quoting/ })).toBeNull();
    await quoteViaMenu();
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    expect(onSend).toHaveBeenCalledWith({ id: "m2", author: "assistant", excerpt: "The answer" });
    expect(screen.queryByRole("group", { name: /Quoting/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "restore" }));
    expect(screen.getByRole("group", { name: "Quoting Claude" })).toBeTruthy();
  });
});
