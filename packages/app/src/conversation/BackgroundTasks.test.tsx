// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BackgroundTasks } from "./BackgroundTasks";

afterEach(cleanup);
const running = { id: "a1", description: "Write docs", kind: "general-purpose", status: "running" } as const;

describe("BackgroundTasks stop control", () => {
  it("renders Stop only on running sub-agent rows and only with onStopTask", () => {
    const tasks = [running, { id: "a2", description: "Done one", status: "completed" }, { id: "a3", description: "Cut", status: "stopped" }, { id: "b", description: "sleep", kind: "bash", status: "running" }] as const;
    const { rerender } = render(<BackgroundTasks tasks={tasks} />);
    expect(screen.queryByLabelText("Stop sub-agent")).toBeNull();
    rerender(<BackgroundTasks tasks={tasks} onStopTask={() => {}} />);
    expect(screen.getAllByLabelText("Stop sub-agent")).toHaveLength(1);
    expect(screen.getByLabelText("Stop sub-agent").getAttribute("title")).toBe("Stop this sub-agent");
  });

  it("calls onStopTask with the id, shows Stopping… and disables, and clears when the task stops", async () => {
    const onStop = vi.fn(() => new Promise<void>(() => {}));
    const { rerender, container } = render(<BackgroundTasks tasks={[running]} onStopTask={onStop} />);
    fireEvent.click(screen.getByLabelText("Stop sub-agent"));
    expect(onStop).toHaveBeenCalledWith("a1");
    await waitFor(() => expect(container.querySelector(".background-task-status")?.textContent).toBe("Stopping…"));
    expect((screen.getByLabelText("Stop sub-agent") as HTMLButtonElement).disabled).toBe(true);
    rerender(<BackgroundTasks tasks={[{ ...running, status: "stopped", summary: "Stopped by you." }]} onStopTask={onStop} />);
    expect(container.querySelector(".background-task-status")?.textContent).toBe("Stopped");
    expect(screen.queryByLabelText("Stop sub-agent")).toBeNull();
  });

  it("restores the button and logs loudly when the stop is rejected", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(<BackgroundTasks tasks={[running]} onStopTask={() => Promise.reject(new Error("host refused"))} />);
    fireEvent.click(screen.getByLabelText("Stop sub-agent"));
    await waitFor(() => expect((screen.getByLabelText("Stop sub-agent") as HTMLButtonElement).disabled).toBe(false));
    expect(container.querySelector(".background-task-status")?.textContent).toBe("Running");
    expect(error.mock.calls.some(c => String(c[0]).includes("subagent.stop_failed") && String(c[0]).includes("host refused"))).toBe(true);
    error.mockRestore();
  });
});
