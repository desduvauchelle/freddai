// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { ThreadTranscript } from "./ThreadTranscript";

const frames = vi.hoisted(() => new Map<string, number>());
// Counts how often each message row is asked to render (a bailed-out row never reaches MessageFrame).
vi.mock("./MessageActions", async () => {
  const actual = await vi.importActual<typeof import("./MessageActions")>("./MessageActions");
  const Real = actual.MessageFrame;
  return { ...actual, MessageFrame: (props: ComponentProps<typeof Real>) => { frames.set(props.message.id, (frames.get(props.message.id) ?? 0) + 1); return <Real {...props} />; } };
});
const tools = vi.hoisted(() => ({ renders: 0 }));
// Counts tool-activity group renders (a bailed-out group never reaches ToolActivity).
vi.mock("./ToolActivity", async () => {
  const actual = await vi.importActual<typeof import("./ToolActivity")>("./ToolActivity");
  const Real = actual.ToolActivity;
  return { ...actual, ToolActivity: (props: ComponentProps<typeof Real>) => { tools.renders++; return <Real {...props} />; } };
});
afterEach(() => { cleanup(); frames.clear(); tools.renders = 0; });

type Msg = { id: string; role: string; text: string };
const conversation = (n: number): Msg[] => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", text: `message ${i}` }));
/** Props the host rebuilds on every render: inline callbacks, a fresh `pending` and `tasks`. */
const host = (messages: Msg[], extra: Partial<ComponentProps<typeof ThreadTranscript>> = {}) => ({
  messages, threadId: "t1", active: false, onQuote: () => {}, renderAttachment: () => null, renderAttachmentImage: () => null,
  readToolText: async () => ({}) as never, readGeneratedFile: async () => ({}) as never, resolveLocalPage: async () => ({ url: "", path: "" }),
  fetchMessage: async () => ({}) as never, onStopTask: async () => {}, onJumpStart: () => {}, reading: { messageId: undefined, stop: () => {} }, ...extra,
});

describe("ThreadTranscript row renders", () => {
  it("does not re-render any message row when the host re-renders with the same messages", () => {
    const messages = conversation(30);
    const { rerender } = render(<ThreadTranscript {...host(messages)}><span>activity</span></ThreadTranscript>);
    expect(frames.size).toBe(30);
    const before = new Map(frames);
    for (let i = 0; i < 5; i++) rerender(<ThreadTranscript {...host(messages)}><span>activity</span></ThreadTranscript>);
    expect(new Map(frames)).toEqual(before);
  });

  it("renders only the new row when one message is appended", () => {
    const messages = conversation(30);
    const { rerender } = render(<ThreadTranscript {...host(messages)} />);
    const before = new Map(frames);
    const next = [...messages, { id: "m30", role: "user", text: "one more" }];
    rerender(<ThreadTranscript {...host(next)} />);
    // The newly appended user message fades in (its class is dropped on the next commit), so it may render twice; no older row renders at all.
    const changed = [...frames].filter(([id, n]) => n !== (before.get(id) ?? 0)).map(([id]) => id);
    // The previous last message may re-render because "live" (streaming) depends on being last; here it is idle, so it must not.
    expect(changed).toEqual(["m30"]);
  });

  it("re-renders the one row whose text changed (streaming)", () => {
    const messages = conversation(10);
    const { rerender } = render(<ThreadTranscript {...host(messages, { active: true })} />);
    const before = new Map(frames);
    const next = messages.map(m => m.id === "m9" ? { ...m, text: "message 9 and more words" } : m);
    rerender(<ThreadTranscript {...host(next, { active: true })} />);
    expect([...frames].filter(([id, n]) => n !== before.get(id)).map(([id]) => id)).toEqual(["m9"]);
  });

  it("renders only the prepended rows when an older page lands above the transcript", () => {
    const all = conversation(40), tail = all.slice(20);
    const tooled = (list: Msg[]) => list.flatMap(m => m.id === "m30" ? [m, { id: "t30", role: "tool", text: "Bash ls" }, { id: "t31", role: "tool", text: "Read a.ts" }] : [m]);
    const first = tooled(tail);
    const { rerender } = render(<ThreadTranscript {...host(first)} />);
    const before = new Map(frames), toolBefore = tools.renders;
    expect(toolBefore).toBe(1);
    // History pages prepend in chunks; the older rows keep their object identity (sync structural sharing).
    for (const start of [14, 8, 0]) rerender(<ThreadTranscript {...host(tooled(all.slice(start)))} />);
    const changed = [...frames].filter(([id, n]) => n !== (before.get(id) ?? 0)).map(([id]) => id).sort();
    expect(changed).toEqual(all.slice(0, 20).map(m => m.id).sort());
    for (const id of changed) expect(frames.get(id)).toBe(1);
    // The tool group already on screen is not rendered again by the new chunks.
    expect(tools.renders).toBe(toolBefore);
  });
});
