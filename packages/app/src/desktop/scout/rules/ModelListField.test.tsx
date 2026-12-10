import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelListField, ScoutModelPickerContext } from "./ModelListField";
import type { Account } from "../../types";

afterEach(cleanup);
const claude = { id: "c1", name: "Work", provider: "claude" } as Account;
const codex = { id: "x1", name: "Me", provider: "codex" } as Account;
const wrap = (ui: React.ReactNode) => render(<ScoutModelPickerContext.Provider value={{ accounts: [claude, codex], native: false }}>{ui}</ScoutModelPickerContext.Provider>);
const m = (agent: string) => ({ agent, model: "freddai-level:normal", effort: "default" });

describe("ModelListField", () => {
  it("shows the default line and adds the first entry", async () => {
    const onChange = vi.fn();
    wrap(<ModelListField models={[]} defaultLabel="Claude Work" onChange={onChange} />);
    expect(screen.getByTestId("step-models-default").textContent).toBe("Default (Claude Work, Normal)");
    await userEvent.click(screen.getByRole("button", { name: "Choose model" }));
    expect(onChange).toHaveBeenCalledWith([m("c1")]);
  });
  it("adds backups up to 3, promotes and removes", async () => {
    const onChange = vi.fn();
    const { rerender } = wrap(<ModelListField models={[m("c1"), m("x1")]} defaultLabel="x" onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: /Add backup/ }));
    expect(onChange).toHaveBeenLastCalledWith([m("c1"), m("x1"), m("c1")]);
    await userEvent.click(screen.getByRole("button", { name: "Move model 2 up" }));
    expect(onChange).toHaveBeenLastCalledWith([m("x1"), m("c1")]);
    await userEvent.click(screen.getByRole("button", { name: "Remove model 1" }));
    expect(onChange).toHaveBeenLastCalledWith([m("x1")]);
    rerender(<ScoutModelPickerContext.Provider value={{ accounts: [claude, codex], native: false }}><ModelListField models={[m("c1"), m("x1"), m("c1")]} defaultLabel="x" onChange={onChange} /></ScoutModelPickerContext.Provider>);
    expect(screen.queryByRole("button", { name: /Add backup/ })).toBeNull();
    expect(screen.getByText(/under 10% usage left/)).toBeTruthy();
  });
});
