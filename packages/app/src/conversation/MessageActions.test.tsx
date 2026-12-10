// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ThreadTranscript } from "./ThreadTranscript";
import { SpeechOutputProvider, type SpeechOutput } from "./speechOutput";

function fake(): SpeechOutput & { speak: ReturnType<typeof vi.fn> } {
  return { kind: "host", speak: vi.fn(async () => {}), finish: vi.fn(async () => {}), stop: vi.fn(async () => {}), warm: vi.fn(async () => {}), release: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) } as never;
}
function coarse(on: boolean) {
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: on && q.includes("coarse"), media: q, addEventListener() {}, removeEventListener() {} }));
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const messages = [
  { id: "u1", role: "user" as const, text: "Question please" },
  { id: "r1", role: "reasoning" as const, text: "thinking about it" },
  { id: "a1", role: "assistant" as const, text: "This is the answer to your question." },
  { id: "t1", role: "tool" as const, text: "Bash ls" },
];

describe("assistant message actions", () => {
  it("renders no Read aloud button, even with a speech output", () => {
    coarse(false);
    render(<SpeechOutputProvider value={fake()}><ThreadTranscript messages={messages} /></SpeechOutputProvider>);
    expect(screen.queryByRole("button", { name: "Read aloud" })).toBeNull();
    cleanup();
    coarse(true);
    render(<SpeechOutputProvider value={fake()}><ThreadTranscript messages={messages} /></SpeechOutputProvider>);
    expect(screen.queryByRole("button", { name: "Read aloud" })).toBeNull();
  });

  it("keeps quote and copy when onQuote is passed, and leaves no empty actions row without it", () => {
    coarse(false);
    const { container, rerender } = render(<ThreadTranscript messages={messages} onQuote={() => {}} />);
    expect(screen.getAllByRole("button", { name: "Quote message" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "Copy message" }).length).toBeGreaterThan(0);
    rerender(<ThreadTranscript messages={messages} />);
    expect(container.querySelector(".message-actions")).toBeNull();
  });
});
