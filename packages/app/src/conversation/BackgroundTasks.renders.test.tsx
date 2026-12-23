// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const buttons = vi.hoisted(() => ({ renders: 0 }));
// Every row's stop Button renders through here, so the count is the number of row re-renders.
vi.mock("@freddai/ui/components/button", async () => {
  const actual = await vi.importActual<typeof import("@freddai/ui/components/button")>("@freddai/ui/components/button");
  const Real = actual.Button;
  return { ...actual, Button: (props: ComponentProps<typeof Real>) => { buttons.renders++; return <Real {...props} />; } };
});
import { BackgroundTasks } from "./BackgroundTasks";

afterEach(() => { cleanup(); buttons.renders = 0; });
const running = { id: "a1", description: "Write docs", kind: "general-purpose", status: "running" } as const;
const other = { id: "a2", description: "Other", kind: "general-purpose", status: "running" } as const;

describe("BackgroundTasks renders", () => {
  it("renders no row when the parent passes a new array with the same task objects", () => {
    const stop = async () => {};
    const { rerender } = render(<BackgroundTasks tasks={[running, other]} onStopTask={stop} />);
    expect(buttons.renders).toBe(2);
    rerender(<BackgroundTasks tasks={[running, other]} onStopTask={stop} />);
    rerender(<BackgroundTasks tasks={[running, other]} onStopTask={stop} />);
    expect(buttons.renders).toBe(2);
  });

  it("renders once (all rows) when a task actually changes", () => {
    const { rerender } = render(<BackgroundTasks tasks={[running, other]} onStopTask={async () => {}} />);
    buttons.renders = 0;
    rerender(<BackgroundTasks tasks={[{ ...running, description: "Write more docs" }, other]} onStopTask={async () => {}} />);
    expect(buttons.renders).toBe(2);
  });

  it("stop acts on the latest onStopTask after the handler changes", () => {
    const first = vi.fn(), second = vi.fn();
    const { rerender } = render(<BackgroundTasks tasks={[running]} onStopTask={first} />);
    rerender(<BackgroundTasks tasks={[running]} onStopTask={second} />);
    fireEvent.click(screen.getByLabelText("Stop sub-agent"));
    expect(second).toHaveBeenCalledWith("a1");
    expect(first).not.toHaveBeenCalled();
  });
});
