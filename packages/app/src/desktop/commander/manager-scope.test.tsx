import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../types";

const api = vi.hoisted(() => ({
  state: vi.fn(), todos: vi.fn(), todoSave: vi.fn(), notes: vi.fn(), noteRead: vi.fn(), noteWrite: vi.fn(),
  proposals: vi.fn(), proposalRespond: vi.fn(), memory: vi.fn(), activity: vi.fn(), managerEnsure: vi.fn(), objectiveSet: vi.fn(),
}));
vi.mock("./api", () => ({ commanderApi: api }));
vi.mock("../Dormouse", () => ({ Dormouse: ({ label }: { label: string }) => <div data-testid="dormouse" aria-label={label} /> }));
import { CommanderView, FirstRun, type FirstComposerApi } from "./CommanderView";

const project = (id: string, name: string): Project => ({ id, name, path: `/p/${id}`, color: "#3b82f6", policy: "inherit", account: null, last: null });
const projects = [project("alpha", "Alpha")];
const scope = { kind: "manager", projectId: "alpha", projectName: "Alpha", projectColor: "#3b82f6" } as const;

beforeEach(() => {
  localStorage.clear();
  api.state.mockResolvedValue(null); api.todos.mockResolvedValue([]); api.proposals.mockResolvedValue([]); api.notes.mockResolvedValue([]); api.activity.mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

/** Stands in for the host's real composer: types a message and sends it through the lock. */
const stubComposer = ({ starting, send }: FirstComposerApi) => <div data-testid="first-composer">
  <textarea aria-label="Message Alpha's manager" readOnly={starting} />
  <button type="button" onClick={() => void send(((document.querySelector("[data-testid=first-composer] textarea") as HTMLTextAreaElement).value), { from: "composer" })}>Composer send</button>
</div>;
const view = (extra: Partial<Parameters<typeof CommanderView>[0]> = {}) => render(<CommanderView scope={scope} projects={projects} renderConversation={() => null} onSelectThread={vi.fn()} onOpenThread={vi.fn()} onNewThread={vi.fn(async () => {})} {...extra} />);

it("manager first run: identity header, one line, three starter prompts, and the first message goes to the caller", async () => {
  const onFirstMessage = vi.fn();
  view({ onFirstMessage, renderFirstComposer: stubComposer });
  expect(await screen.findByText("This is Alpha's manager. Tell it what to keep track of.")).toBeTruthy();
  expect(screen.getByText("Manager")).toBeTruthy();
  expect(screen.queryByTestId("dormouse")).toBeNull();
  expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
  expect(within(screen.getByRole("group", { name: "Suggestions" })).getAllByRole("button")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "What needs me right now?" }));
  expect(onFirstMessage).toHaveBeenLastCalledWith("What needs me right now?");
  fireEvent.change(await screen.findByLabelText("Message Alpha's manager"), { target: { value: "Watch the build" } });
  fireEvent.click(await screen.findByRole("button", { name: "Composer send" }));
  expect(onFirstMessage).toHaveBeenLastCalledWith("Watch the build", { from: "composer" });
  expect(api.state).toHaveBeenCalledWith("alpha");
});

it("manager panel: Board, Activity, Threads first; global-only tabs and footer are hidden", async () => {
  view();
  expect(screen.queryByRole("dialog", { name: "Manager tools" })).toBeNull(); // first run: the form is not covered
  fireEvent.click(await screen.findByRole("button", { name: "Tools" }));
  const panel = await screen.findByRole("dialog", { name: "Manager tools" });
  const labels = within(panel).getAllByRole("tab").map(t => (t.textContent ?? "").replace(/\d+$/, ""));
  expect(labels).toEqual(["Board", "Activity", "Threads", "Notes", "Schedules"]);
  expect(within(panel).queryByText("Personality & memory")).toBeNull();
  expect(within(panel).queryByRole("tab", { name: /Needs you/ })).toBeNull();
  expect(screen.getByRole("tab", { name: "Board" }).getAttribute("aria-selected")).toBe("true");
});

it("the Activity tab polls the log, lists entries and shows the empty state", async () => {
  view();
  expect(api.activity).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Tools" }));
  fireEvent.click(await screen.findByRole("tab", { name: "Activity" }));
  expect(await screen.findByText("Nothing yet. Everything the manager does is listed here.")).toBeTruthy();
  await waitFor(() => expect(api.activity).toHaveBeenCalledWith({ project: "alpha", limit: 200 }));
});

it("a stored global-only tab falls back to Board for a manager", async () => {
  localStorage.setItem("freddai.commander.tools.manager", JSON.stringify({ open: true, tab: "memory" }));
  view();
  await screen.findByRole("dialog", { name: "Manager tools" });
  expect(screen.getByRole("tab", { name: "Board" }).getAttribute("aria-selected")).toBe("true");
});

it("first message: shows Starting…, blocks a second launch, then refreshes", async () => {
  let release!: () => void;
  const onFirstMessage = vi.fn(() => new Promise<void>(r => { release = r; }));
  view({ onFirstMessage, renderFirstComposer: stubComposer });
  fireEvent.change(await screen.findByLabelText("Message Alpha's manager"), { target: { value: "Watch the build" } });
  const send = screen.getByRole("button", { name: "Composer send" });
  fireEvent.click(send);
  fireEvent.click(send);
  fireEvent.click(screen.getByRole("button", { name: "What needs me right now?" }));
  expect(await screen.findByText("Starting…")).toBeTruthy();
  expect((screen.getByRole("button", { name: "What needs me right now?" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByLabelText("Message Alpha's manager") as HTMLTextAreaElement).readOnly).toBe(true);
  expect(onFirstMessage).toHaveBeenCalledTimes(1);
  const before = api.state.mock.calls.length;
  release();
  await waitFor(() => expect(screen.queryByText("Starting…")).toBeNull());
  expect(api.state.mock.calls.length).toBeGreaterThan(before);
  expect(onFirstMessage).toHaveBeenCalledTimes(1);
});

const withObjective = (objective: string | null): Project => ({ ...project("alpha", "Alpha"), objective } as Project);

it("first run without an objective: asks what the manager should do and shows the editor above the chips", async () => {
  view({ managedProject: withObjective(null), onFirstMessage: vi.fn() });
  expect(await screen.findByText("What should I be doing for Alpha?")).toBeTruthy();
  expect(screen.getByText("Set my objective so I know what to track.")).toBeTruthy();
  expect(screen.queryByText("This is Alpha's manager. Tell it what to keep track of.")).toBeNull();
  const editor = screen.getAllByLabelText("Objective")[0] as HTMLTextAreaElement;
  expect(editor.maxLength).toBe(4000);
  const chips = screen.getByRole("group", { name: "Suggestions" });
  expect(editor.compareDocumentPosition(chips) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("first run with an objective: shows it under the headline, plus where tone comes from", async () => {
  view({ managedProject: withObjective("Ship the beta by March"), onFirstMessage: vi.fn() });
  expect(await screen.findByText("This is Alpha's manager. Tell it what to keep track of.")).toBeTruthy();
  expect(screen.getAllByText("Ship the beta by March").length).toBeGreaterThan(0);
  expect(screen.getByText("Tone and profile come from Master Chief")).toBeTruthy();
  expect(screen.queryByText("What should I be doing for Alpha?")).toBeNull();
});

it("first run renders the host composer and chips still send plain text", () => {
  const onSend = vi.fn();
  render(<FirstRun name="Alpha" onSend={onSend} composer={<div data-testid="host-composer" />} />);
  expect(screen.getByTestId("host-composer")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Give me a status of this project" }));
  expect(onSend).toHaveBeenCalledWith("Give me a status of this project");
});

it("header objective line: shows the text, or 'No objective set' with a Set objective action that opens the editor", async () => {
  const { unmount } = view({ managedProject: withObjective("Ship the beta by March"), onFirstMessage: vi.fn() });
  expect((await screen.findByRole("button", { name: /Objective: Ship the beta by March/ })).textContent).toBe("Ship the beta by March");
  unmount();
  view({ managedProject: withObjective(null), onFirstMessage: vi.fn() });
  expect(await screen.findByText("No objective set")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Set objective" }));
  expect(await screen.findByRole("dialog", { name: "Edit objective" })).toBeTruthy();
});

it("header objective save: calls project_objective_set and surfaces failures", async () => {
  api.objectiveSet.mockRejectedValue(new Error("Objective is limited to 4000 characters"));
  view({ managedProject: withObjective(null), onFirstMessage: vi.fn(), threads: [] });
  fireEvent.click(await screen.findByRole("button", { name: "Set objective" }));
  const dialog = await screen.findByRole("dialog", { name: "Edit objective" });
  fireEvent.change(within(dialog).getByLabelText("Objective"), { target: { value: "Keep it green" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save objective" }));
  expect((await within(dialog).findByRole("alert")).textContent).toContain("limited to 4000");
  expect(api.objectiveSet).toHaveBeenCalledWith("alpha", "Keep it green");
});
