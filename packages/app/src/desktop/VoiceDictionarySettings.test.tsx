import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
import { VoiceDictionarySettings } from "./VoiceDictionarySettings";

const rule = (over: object = {}) => ({ id: "r1", heard: "Ardia", replacement: "RDS", enabled: true, keepAfter: [], source: "settings", createdAt: 1, updatedAt: 1, ...over });
let rules: ReturnType<typeof rule>[];
beforeEach(() => {
  invoke.mockReset(); rules = [rule()];
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "voice_dictionary_list") return { rules };
    if (cmd === "voice_dictionary_preview") return { text: "the RDS CLI", hits: [{ ruleId: "r1", heard: "Ardia", replacement: "RDS" }] };
    return rule();
  });
});
afterEach(cleanup);

describe("VoiceDictionarySettings", () => {
  it("lists rules with keep-after note and agent badge", async () => {
    rules = [rule({ keepAfter: ["AWS", "Amazon"] }), rule({ id: "r2", heard: "foo", replacement: "bar", source: "agent", enabled: false })];
    render(<VoiceDictionarySettings />);
    expect(await screen.findByText("except after AWS, Amazon")).toBeTruthy();
    expect(screen.getByText("Added by Master Chief")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Enable rule foo → bar" }).getAttribute("aria-checked")).toBe("false");
  });
  it("shows a load error visibly", async () => {
    invoke.mockRejectedValue("dictionary file is corrupt");
    render(<VoiceDictionarySettings />);
    expect((await screen.findByRole("alert")).textContent).toContain("dictionary file is corrupt");
  });
  it("adds a rule with parsed keep-after", async () => {
    render(<VoiceDictionarySettings />);
    const form = await screen.findByRole("form", { name: "Add rule" });
    await userEvent.type(within(form).getByLabelText("Heard as"), "teh");
    await userEvent.type(within(form).getByLabelText("Replace with"), "the");
    await userEvent.type(within(form).getByLabelText("Keep after (optional)"), "AWS, Amazon");
    await userEvent.click(within(form).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("voice_dictionary_add", { input: { heard: "teh", replacement: "the", keepAfter: ["AWS", "Amazon"] } }));
  });
  it("shows the field error from the host inline", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_dictionary_list") return { rules };
      throw "heard: must not be empty";
    });
    render(<VoiceDictionarySettings />);
    const form = await screen.findByRole("form", { name: "Add rule" });
    await userEvent.click(within(form).getByRole("button", { name: "Add" }));
    expect((await within(form).findByRole("alert")).textContent).toBe("heard: must not be empty");
  });
  it("tells the user to write letter-by-letter words in capitals", async () => {
    render(<VoiceDictionarySettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit Ardia → RDS" }));
    expect(screen.getAllByText(/letter-by-letter words in capitals, e\.g\. RDS CLI/).length).toBeGreaterThan(0);
  });
  it("edits a rule", async () => {
    render(<VoiceDictionarySettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit Ardia → RDS" }));
    const form = screen.getByRole("form", { name: "Edit rule" });
    const repl = within(form).getByLabelText("Replace with");
    await userEvent.clear(repl); await userEvent.type(repl, "Ardia CLI");
    await userEvent.type(within(form).getByLabelText("Keep after (optional)"), "AWS");
    await userEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("voice_dictionary_update", { id: "r1", patch: { heard: "Ardia", replacement: "Ardia CLI", keepAfter: ["AWS"] } }));
  });
  it("toggles a rule", async () => {
    render(<VoiceDictionarySettings />);
    await userEvent.click(await screen.findByRole("switch", { name: "Enable rule Ardia → RDS" }));
    expect(invoke).toHaveBeenCalledWith("voice_dictionary_update", { id: "r1", patch: { enabled: false } });
  });
  it("asks before removing", async () => {
    render(<VoiceDictionarySettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Remove Ardia → RDS" }));
    expect(invoke).not.toHaveBeenCalledWith("voice_dictionary_remove", expect.anything());
    await userEvent.click(screen.getByRole("button", { name: "Keep" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove Ardia → RDS" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm remove Ardia → RDS" }));
    expect(invoke).toHaveBeenCalledWith("voice_dictionary_remove", { id: "r1" });
  });
  it("previews corrected text with the change highlighted", async () => {
    render(<VoiceDictionarySettings />);
    await userEvent.type(await screen.findByLabelText("Try it"), "the Ardia CLI");
    const out = await screen.findByTestId("dictionary-preview");
    expect(out.textContent).toBe("the RDS CLI");
    expect(out.querySelector("mark")?.textContent).toBe("RDS");
    expect(invoke).toHaveBeenCalledWith("voice_dictionary_preview", { text: "the Ardia CLI" });
  });
});
