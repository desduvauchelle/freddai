// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { ThreadTranscript } from "./ThreadTranscript";
import { QuoteChip } from "./QuoteBlock";
import { buildQuote, quoteExcerpt, useQuoteDrafts } from "./quote";
import { HIGHLIGHT_MS } from "./jumpToMessage";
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

describe("QuoteBlock in the transcript", () => {
  it("shows author and excerpt before the text, labels the agent, and stacks several quotes", () => {
    render(<ThreadTranscript agentName="Claude" messages={[
      { id: "1", role: "user", text: "Reply text", quotes: [q("a", "assistant", "First thing"), q("b", "user", "Second thing")] },
    ]} />);
    const article = screen.getByLabelText("Your message");
    const blocks = within(article).getAllByRole("button", { name: /^Go to quoted message from/ });
    expect(blocks.map(b => b.getAttribute("aria-label"))).toEqual(["Go to quoted message from Claude", "Go to quoted message from You"]);
    expect(blocks[0].textContent).toContain("First thing");
    expect(blocks[1].textContent).toContain("Second thing");
    const text = within(article).getByText("Reply text");
    expect(blocks[0].compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("falls back to Assistant and renders nothing when there are no quotes", () => {
    const { container, rerender } = render(<ThreadTranscript messages={[{ id: "1", role: "user", text: "Plain" }]} />);
    expect(container.querySelector(".quote-block")).toBeNull();
    rerender(<ThreadTranscript messages={[{ id: "1", role: "user", text: "x", quotes: [q("a", "assistant")] }]} />);
    expect(screen.getByRole("button", { name: "Go to quoted message from Assistant" })).toBeTruthy();
  });

  it("puts data-message-id on every message including pending", () => {
    const { container } = render(<ThreadTranscript messages={[{ id: "phone:abc", role: "user", text: "Hi" }]} pending={[{ id: "p1", text: "Sending", quotes: [q("phone:abc")] }]} />);
    expect(container.querySelector('[data-message-id="phone:abc"]')).toBeTruthy();
    expect(container.querySelector('[data-message-id="p1"]')).toBeTruthy();
    expect(container.querySelector('[data-message-id="p1"] .quote-block')).toBeTruthy();
  });
});

describe("jumping to the original", () => {
  const messages: Message[] = [
    { id: "phone:abc", role: "assistant", text: "The original" },
    { id: "2", role: "user", text: "Follow up", quotes: [q("phone:abc", "assistant", "The original")] },
  ];

  it("scrolls the original into view, highlights it, and removes the highlight after the timeout", () => {
    vi.useFakeTimers();
    const onJumpStart = vi.fn();
    const { container } = render(<ThreadTranscript messages={messages} onJumpStart={onJumpStart} />);
    fireEvent.click(screen.getByRole("button", { name: /Go to quoted message/ }));
    const original = container.querySelector('[data-message-id="phone:abc"]')!;
    expect(onJumpStart).toHaveBeenCalled();
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "center" }));
    expect(scrollIntoView.mock.contexts[0]).toBe(original);
    expect(original.classList.contains("message-highlight")).toBe(true);
    act(() => { vi.advanceTimersByTime(HIGHLIGHT_MS + 10); });
    expect(original.classList.contains("message-highlight")).toBe(false);
  });

  it("lets the pin-to-bottom logic go by announcing a user scroll", () => {
    const { container } = render(<div id="viewport"><ThreadTranscript messages={messages} /></div>);
    const seen = vi.fn();
    container.querySelector("#viewport")!.addEventListener("freddai:user-scroll", seen);
    fireEvent.click(screen.getByRole("button", { name: /Go to quoted message/ }));
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("pages older history until the original appears, showing Finding original… meanwhile", async () => {
    const pages = [[{ id: "old1", role: "user", text: "older" }], [{ id: "phone:abc", role: "assistant", text: "The original" }]];
    let released = 0;
    function Harness() {
      const [loaded, setLoaded] = useState<Message[]>([]);
      return <ThreadTranscript messages={[...loaded, messages[1]]} onLoadOlder={async () => {
        const page = pages[released++];
        if (!page) return false;
        await new Promise(r => setTimeout(r, 20));
        setLoaded(old => [...page, ...old]);
        return released < pages.length;
      }} />;
    }
    const { container } = render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /Go to quoted message/ }));
    expect((await screen.findByRole("status")).textContent).toBe("Finding original…");
    await waitFor(() => expect(container.querySelector('[data-message-id="phone:abc"]')?.classList.contains("message-highlight")).toBe(true));
    expect(released).toBe(2);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says Original not available when no more pages exist, and when there is no way to load older", async () => {
    const onLoadOlder = vi.fn(async () => false);
    const { rerender } = render(<ThreadTranscript messages={[messages[1]]} onLoadOlder={onLoadOlder} />);
    fireEvent.click(screen.getByRole("button", { name: /Go to quoted message/ }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Original not available"));
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    rerender(<ThreadTranscript key="b" messages={[messages[1]]} />);
    fireEvent.click(screen.getByRole("button", { name: /Go to quoted message/ }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Original not available"));
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("gives up after ten pages", async () => {
    const onLoadOlder = vi.fn(async () => true);
    render(<ThreadTranscript messages={[messages[1]]} onLoadOlder={onLoadOlder} />);
    fireEvent.click(screen.getByRole("button", { name: /Go to quoted message/ }));
    expect((await screen.findByText("Original not available", {}, { timeout: 4000 }))).toBeTruthy();
    expect(onLoadOlder).toHaveBeenCalledTimes(10);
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
    fireEvent.click(within(screen.getByLabelText("Your message")).getByRole("button", { name: "Copy message" }));
    expect((await screen.findByRole("alert")).textContent).toContain("denied");
  });

  it("has hover action buttons for user and assistant messages only", () => {
    const onQuote = vi.fn();
    const { container } = render(<ThreadTranscript messages={messages} onQuote={onQuote} pending={[{ id: "p", text: "Sending", sending: true }]} />);
    expect(container.querySelectorAll(".message-actions")).toHaveLength(2);
    fireEvent.click(within(screen.getByLabelText("Your message", { selector: '[data-message-id="m1"]' })).getByRole("button", { name: "Quote message" }));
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
  it("shows after quoting, dismisses, and is handed to the send then cleared", () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    fireEvent.click(screen.getByRole("button", { name: "Quote message" }));
    expect(screen.getByRole("group", { name: "Quoting Claude" }).textContent).toContain("The answer");
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    expect(screen.queryByRole("group", { name: /Quoting/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Quote message" }));
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    expect(onSend).toHaveBeenCalledWith({ id: "m2", author: "assistant", excerpt: "The answer" });
    expect(screen.queryByRole("group", { name: /Quoting/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "restore" }));
    expect(screen.getByRole("group", { name: "Quoting Claude" })).toBeTruthy();
  });
});
