// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { ThreadTranscript } from "./ThreadTranscript";

const seen = vi.hoisted(() => ({ renders: 0, last: null as null | { tasks: readonly unknown[]; onStopTask?: (id: string) => unknown } }));
// A default-comparison memo stands in for BackgroundTasks: it re-renders exactly when ThreadTranscript hands it a different prop identity.
vi.mock("./BackgroundTasks", async () => {
  const { memo } = await import("react");
  return { BackgroundTasks: memo((props: { tasks: readonly unknown[]; onStopTask?: (id: string) => unknown }) => { seen.renders++; seen.last = props; return null; }) };
});
afterEach(() => { cleanup(); seen.renders = 0; seen.last = null; });

const tool = { id: "m1", role: "tool", text: JSON.stringify({ type: "tool_use", id: "tu1", name: "Task", input: {} }) };
const messages = [{ id: "m0", role: "user", text: "go" }, tool];
const task = { id: "a1", description: "Write docs", kind: "general-purpose", status: "running", tool_use_id: "tu1" };
const host = (extra: Partial<ComponentProps<typeof ThreadTranscript>> = {}) => ({
  messages: messages as never, threadId: "t1", active: false, onQuote: () => {}, renderAttachment: () => null, renderAttachmentImage: () => null,
  readToolText: async () => ({}) as never, readGeneratedFile: async () => ({}) as never, resolveLocalPage: async () => ({ url: "", path: "" }),
  fetchMessage: async () => ({}) as never, onStopTask: async () => {}, onJumpStart: () => {}, reading: { messageId: undefined, stop: () => {} }, ...extra,
});

describe("ThreadTranscript background tasks props", () => {
  it("does not re-render BackgroundTasks when the host re-renders with the same (empty) tasks", () => {
    const { rerender } = render(<ThreadTranscript {...host({ tasks: [] })} />);
    expect(seen.renders).toBeGreaterThan(0);
    const before = seen.renders;
    rerender(<ThreadTranscript {...host({ tasks: [] })} />);
    rerender(<ThreadTranscript {...host({ tasks: [] })} />);
    expect(seen.renders).toBe(before);
  });

  it("does not re-render for a new tasks array with unchanged content, renders when a task changes", () => {
    const { rerender } = render(<ThreadTranscript {...host({ tasks: [task] as never })} />);
    const before = seen.renders;
    rerender(<ThreadTranscript {...host({ tasks: [task] as never })} />);
    expect(seen.renders).toBe(before);
    rerender(<ThreadTranscript {...host({ tasks: [{ ...task, status: "completed" }] as never })} />);
    expect(seen.renders).toBeGreaterThan(before);
  });

  it("the stable stop handler calls the host's latest onStopTask", () => {
    const first = vi.fn(), second = vi.fn();
    const { rerender } = render(<ThreadTranscript {...host({ tasks: [task] as never, onStopTask: first })} />);
    const handler = seen.last!.onStopTask!;
    rerender(<ThreadTranscript {...host({ tasks: [task] as never, onStopTask: second })} />);
    handler("a1");
    expect(second).toHaveBeenCalledWith("a1");
    expect(first).not.toHaveBeenCalled();
  });
});
