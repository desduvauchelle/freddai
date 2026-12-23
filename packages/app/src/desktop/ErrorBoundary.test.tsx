import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const report = vi.hoisted(() => vi.fn());
vi.mock("./ui-error", () => ({ reportUiError: report }));
import { ErrorBoundary, ErrorBoundaryButton } from "./ErrorBoundary";

function Bomb({ explode }: { explode: boolean }) {
  if (explode) throw new Error("render exploded");
  return <p>fine</p>;
}

beforeEach(() => { report.mockReset(); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("ErrorBoundary", () => {
  it("shows a visible alert with title, message and actions, and reports with component stack and extra", () => {
    render(<ErrorBoundary scope="t.scope" title="Thing broke" extra={() => ({ itemId: "i1" })} actions={() => <ErrorBoundaryButton>Do it</ErrorBoundaryButton>}><Bomb explode /></ErrorBoundary>);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Thing broke");
    expect(alert.textContent).toContain("Something went wrong showing this. The error was saved to the log.");
    expect(alert.textContent).toContain("render exploded");
    expect(screen.getByRole("button", { name: "Do it" })).toBeTruthy();
    expect(report).toHaveBeenCalledWith("t.scope", expect.objectContaining({ message: "render exploded" }), expect.objectContaining({ itemId: "i1", componentStack: expect.stringContaining("Bomb") }));
  });

  it("renders children again after the reset action", () => {
    function Host() {
      const [explode, setExplode] = useState(true);
      return <ErrorBoundary scope="s" title="T" actions={reset => <button type="button" onClick={() => { setExplode(false); reset(); }}>Retry</button>}><Bomb explode={explode} /></ErrorBoundary>;
    }
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText("fine")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears the error when resetKey changes", () => {
    const { rerender } = render(<ErrorBoundary scope="s" title="T" resetKey="a"><Bomb explode /></ErrorBoundary>);
    expect(screen.getByRole("alert")).toBeTruthy();
    rerender(<ErrorBoundary scope="s" title="T" resetKey="b"><Bomb explode={false} /></ErrorBoundary>);
    expect(screen.getByText("fine")).toBeTruthy();
  });
});
