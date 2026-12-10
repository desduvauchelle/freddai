import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ list: vi.fn(), readText: vi.fn(), writeText: vi.fn(), upload: vi.fn(), replace: vi.fn(), delete: vi.fn(), mkdir: vi.fn(), createFromShared: vi.fn(), readBytes: vi.fn() }));
vi.mock("../buckets/bucket-skills", () => ({ bucketSkills: api, skillMdPath: (s: string) => `${s}/SKILL.md` }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ skills: [{ name: "tone", scope: "global" }, { name: "pricing", scope: "global" }, { name: "proj-only", scope: "project" }] })) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));
vi.mock("../../native-drops", () => ({ listenNativeDrops: vi.fn(async () => () => {}) }));
// PDF rendering needs a real canvas and worker; jsdom has neither, so pdfjs is mocked here.
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "worker.js" }));
vi.mock("pdfjs-dist", () => ({ GlobalWorkerOptions: {}, getDocument: () => ({ destroy: async () => {}, promise: Promise.resolve({ numPages: 3, getPage: async () => ({ getViewport: () => ({ width: 10, height: 10 }), render: () => ({ promise: Promise.resolve() }) }) }) }) }));

import { SkillStepPanel } from "./SkillStepPanel";

const e = (path: string, kind: "file" | "dir" = "file", size = 100) => ({ path, name: path.split("/").pop()!, kind, size, mtime: 1 });
const ENTRIES = [e("tone/SKILL.md", "file", 2048), e("tone/refs", "dir", 0), e("tone/refs/price.pdf", "file", 5000), e("tone/notes.txt")];

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.URL.createObjectURL ??= () => "blob:x"; globalThis.URL.revokeObjectURL ??= () => {};
});
beforeEach(() => {
  Object.values(api).forEach(f => f.mockReset());
  api.list.mockResolvedValue({ dir: "/data/tone", exists: true, entries: ENTRIES });
  api.readText.mockImplementation(async (_b: string, p: string) => (p === "tone/SKILL.md" ? "# Instructions\nBe nice" : "notes"));
  api.writeText.mockResolvedValue({ path: "x", bytes: 1 });
  api.delete.mockResolvedValue({ path: "x" });
  api.readBytes.mockResolvedValue(new Uint8Array([1, 2, 3]));
});
afterEach(cleanup);

describe("SkillStepPanel", () => {
  it("renders the tree with SKILL.md first and the footer summary", async () => {
    render(<SkillStepPanel bucketId="b1" skillName="tone" />);
    await screen.findByTestId("skill-browser");
    const rows = screen.getAllByTestId("skill-row").map(r => r.getAttribute("data-path"));
    expect(rows).toEqual(["tone/SKILL.md", "tone/refs", "tone/notes.txt"]);
    expect(screen.getByTestId("skill-footer").textContent).toBe("3 files · 7.0 KB");
  });

  it("loads SKILL.md by default and saves edits with writeText", async () => {
    const user = userEvent.setup();
    render(<SkillStepPanel bucketId="b1" skillName="tone" />);
    const ta = (await screen.findByLabelText("Contents of SKILL.md")) as HTMLTextAreaElement;
    await waitFor(() => expect(ta.value).toBe("# Instructions\nBe nice"));
    expect(api.readText).toHaveBeenCalledWith("b1", "tone/SKILL.md");
    expect(screen.getByTestId("skill-save-status").textContent).toBe("Saved");
    fireEvent.change(ta, { target: { value: "# Instructions\nBe nice!" } }); // fireEvent: jsdom has no layout, so the resizable handle steals user-event clicks
    expect(screen.getByTestId("skill-save-status").textContent).toBe("Unsaved changes");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writeText).toHaveBeenCalledWith("b1", "tone/SKILL.md", "# Instructions\nBe nice!"));
    await waitFor(() => expect(screen.getByTestId("skill-save-status").textContent).toBe("Saved"));
  });

  it("shows an inline error when save fails", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    api.writeText.mockRejectedValue(new Error("disk full"));
    const user = userEvent.setup();
    render(<SkillStepPanel bucketId="b1" skillName="tone" />);
    const ta = await screen.findByLabelText("Contents of SKILL.md");
    await waitFor(() => expect((ta as HTMLTextAreaElement).value).not.toBe(""));
    fireEvent.change(ta, { target: { value: "changed" } });
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("disk full");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("confirms before deleting, then calls delete", async () => {
    const user = userEvent.setup();
    render(<SkillStepPanel bucketId="b1" skillName="tone" />);
    await screen.findByTestId("skill-browser");
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions for notes.txt" }), { key: "Enter" });
    await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
    const dlg = await screen.findByRole("dialog");
    expect(api.delete).not.toHaveBeenCalled();
    await user.click(within(dlg).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("b1", "tone/notes.txt"));
  });

  it("previews a PDF with page count and actions", async () => {
    const user = userEvent.setup();
    render(<SkillStepPanel bucketId="b1" skillName="tone" />);
    await screen.findByTestId("skill-browser");
    await user.click(screen.getByText("refs"));
    await user.click(await screen.findByText("price.pdf"));
    await waitFor(() => { expect(screen.getByTestId("pdf-pages").textContent).toBe(" / 3"); expect((screen.getByLabelText("Page number") as HTMLInputElement).value).toBe("1"); });
    expect(screen.getByRole("button", { name: /Replace/ })).toBeTruthy();
  });

  it("shows '+ N more' for folders over 50 entries", async () => {
    api.list.mockResolvedValue({ dir: "/d", exists: true, entries: [e("tone/SKILL.md"), ...Array.from({ length: 60 }, (_, i) => e(`tone/f${String(i).padStart(2, "0")}.txt`))] });
    render(<SkillStepPanel bucketId="b1" skillName="tone" />);
    await screen.findByTestId("skill-browser");
    expect(screen.getAllByTestId("skill-row")).toHaveLength(50);
    fireEvent.click(screen.getByText("+ 11 more"));
    expect(screen.getAllByTestId("skill-row")).toHaveLength(61);
  });

  it("empty state: creates a blank skill with a SKILL.md template", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<SkillStepPanel bucketId="b1" onSkillNameChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "New blank skill" }));
    await user.type(screen.getByLabelText("Skill name"), "voice");
    api.list.mockResolvedValue({ dir: "/d", exists: true, entries: [e("voice/SKILL.md")] });
    api.mkdir.mockResolvedValue({ path: "voice" });
    await user.click(screen.getByRole("button", { name: "Create skill" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("voice"));
    expect(api.mkdir).toHaveBeenCalledWith("b1", "voice");
    const [, path, content] = api.writeText.mock.calls[0];
    expect(path).toBe("voice/SKILL.md");
    expect(content).toContain("name: voice");
    expect(content).toContain("# Instructions");
    await screen.findByTestId("skill-browser");
  });

  it("empty state: starts from a shared skill via createFromShared", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    api.createFromShared.mockResolvedValue({ skill: "pricing" });
    render(<SkillStepPanel bucketId="b1" onSkillNameChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Start from an existing skill" }));
    expect(screen.queryByText("proj-only")).toBeNull();
    api.list.mockResolvedValue({ dir: "/d", exists: true, entries: [e("pricing/SKILL.md")] });
    await user.click(await screen.findByRole("button", { name: "pricing" }));
    await waitFor(() => expect(api.createFromShared).toHaveBeenCalledWith("b1", "pricing"));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("pricing"));
  });

  it("shows the empty state when the named skill folder is missing", async () => {
    api.list.mockResolvedValue({ dir: "/d", exists: false, entries: [] });
    render(<SkillStepPanel bucketId="b1" skillName="ghost" />);
    expect(await screen.findByTestId("skill-empty")).toBeTruthy();
  });
});
