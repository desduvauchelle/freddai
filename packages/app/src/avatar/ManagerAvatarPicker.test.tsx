// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ManagerAvatarPicker } from "./ManagerAvatarPicker";

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(cleanup);

async function openPicker(save: (a: never) => Promise<void>, avatar?: { style: "pixel"; fur?: string } | null, color = "#336699") {
  render(<ManagerAvatarPicker name="Demo" color={color} avatar={avatar as never} save={save as never} />);
  fireEvent.click(screen.getByRole("button", { name: "Change Demo avatar" }));
  await screen.findByText("Avatar");
}
const pixelTab = () => fireEvent.mouseDown(screen.getByRole("tab", { name: "Pixel" }), { button: 0 });

describe("ManagerAvatarPicker", () => {
  it("defaults the pixel fur to the project colour and lets an explicit fur win", async () => {
    await openPicker(vi.fn().mockResolvedValue(undefined), { style: "pixel" }, "#464e78");
    pixelTab();
    expect((await screen.findByRole("button", { name: "Midnight" })).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Rust" }).getAttribute("aria-pressed")).toBe("false");
    cleanup();
    await openPicker(vi.fn().mockResolvedValue(undefined), { style: "pixel", fur: "ash" }, "#464e78");
    pixelTab();
    expect((await screen.findByRole("button", { name: "Ash" })).getAttribute("aria-pressed")).toBe("true");
  });
  it("saves the chosen fur with the right payload and shows it at once", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    await openPicker(save);
    pixelTab();
    fireEvent.click(await screen.findByRole("button", { name: "Cocoa" }));
    expect(save).toHaveBeenCalledWith({ style: "pixel", fur: "cocoa" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Cocoa" }).getAttribute("aria-pressed")).toBe("true"));
    expect(screen.getByRole("button", { name: "Change Demo avatar" }).querySelector("[data-style]")?.getAttribute("data-style")).toBe("pixel");
  });
  it("saves a soft shape with the current colour and a colour with the current shape", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    await openPicker(save);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Soft" }), { button: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "Bloom" }));
    expect(save).toHaveBeenLastCalledWith({ style: "soft", shape: "bloom", color: "sky" });
    fireEvent.click(screen.getByRole("button", { name: "Rose" }));
    expect(save).toHaveBeenLastCalledWith({ style: "soft", shape: "bloom", color: "rose" });
  });
  it("reverts and shows the error when the save fails", async () => {
    const save = vi.fn().mockRejectedValue(new Error("Invalid avatar fur \"neon\""));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await openPicker(save, { style: "pixel", fur: "ash" });
    pixelTab();
    fireEvent.click(await screen.findByRole("button", { name: "Golden" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Invalid avatar fur");
    expect(screen.getByRole("button", { name: "Golden" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Ash" }).getAttribute("aria-pressed")).toBe("true");
    spy.mockRestore();
  });
});
