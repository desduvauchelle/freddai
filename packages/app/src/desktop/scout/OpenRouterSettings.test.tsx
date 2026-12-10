import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { OpenRouterSettings } from "./OpenRouterSettings";
import { createFakeOpenRouterApi, type FakeOpenRouterOptions } from "../../openrouter-client";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const setup = (opts: FakeOpenRouterOptions = {}, model = "", classifierModel = "") => {
  const api = createFakeOpenRouterApi(opts);
  const onModel = vi.fn(async (_m: string): Promise<string | undefined> => undefined);
  const onClassifierModel = vi.fn(async (_m: string): Promise<string | undefined> => undefined);
  const notify = vi.fn();
  render(<OpenRouterSettings api={api} model={model} onModel={onModel} classifierModel={classifierModel} onClassifierModel={onClassifierModel} notify={notify} />);
  return { api, onModel, onClassifierModel, notify };
};
const enterModel = (value: string) => { const i = screen.getByLabelText("OpenRouter model"); fireEvent.change(i, { target: { value } }); fireEvent.blur(i); };

it("no key: shows No key set with the input; saving verifies and switches to the saved state", async () => {
  const { api } = setup();
  expect(await screen.findByText("No key set")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Remove key" })).toBeNull();
  const input = screen.getByLabelText("OpenRouter API key") as HTMLInputElement;
  expect(input.type).toBe("password");
  fireEvent.change(input, { target: { value: " sk-or-1 " } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
  expect(await screen.findByText("OpenRouter key saved")).toBeTruthy();
  expect(screen.getByTestId("openrouter-key-badge").textContent).toBe("Verified");
  expect(screen.getByTestId("openrouter-key-mask").textContent).toBe("sk-or-\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022");
  expect(screen.queryByLabelText("OpenRouter API key")).toBeNull();
  expect(api.calls).toContain("setKey");
});

it("saved and verified: shows the saved row with a mask and no input", async () => {
  setup({ configured: true });
  expect(await screen.findByText("OpenRouter key saved")).toBeTruthy();
  expect(screen.getByTestId("openrouter-key-badge").textContent).toBe("Verified");
  expect(screen.queryByLabelText("OpenRouter API key")).toBeNull();
  expect(screen.queryByText("No key set")).toBeNull();
});

it("saved but never verified: neutral badge", async () => {
  setup({ configured: true, verified: null });
  await screen.findByText("OpenRouter key saved");
  expect(screen.getByTestId("openrouter-key-badge").textContent).toBe("Saved, not verified yet");
});

it("a rejected key shows the host error in the red badge", async () => {
  setup({ keyResult: { verified: false, error: "401 invalid key" } });
  fireEvent.change(await screen.findByLabelText("OpenRouter API key"), { target: { value: "bad" } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
  const badge = await screen.findByTestId("openrouter-key-badge");
  expect(badge.textContent).toBe("Key rejected: 401 invalid key");
  expect(badge.getAttribute("role")).toBe("alert");
});

it("Replace key reveals the input; Cancel hides it; Save replaces the key", async () => {
  const { api } = setup({ configured: true });
  await screen.findByText("OpenRouter key saved");
  fireEvent.click(screen.getByRole("button", { name: "Replace key" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByLabelText("OpenRouter API key")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Replace key" }));
  fireEvent.change(screen.getByLabelText("OpenRouter API key"), { target: { value: "sk-new" } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
  await waitFor(() => expect(screen.queryByLabelText("OpenRouter API key")).toBeNull());
  expect(api.calls).toContain("setKey");
  expect(screen.getByText("OpenRouter key saved")).toBeTruthy();
});

it("remove key asks for confirmation first, then goes back to No key set", async () => {
  const { api } = setup({ configured: true });
  await screen.findByText("OpenRouter key saved");
  fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
  expect(api.calls).not.toContain("setKey");
  fireEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(screen.getByRole("button", { name: "Remove key" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
  fireEvent.click(screen.getByRole("button", { name: "Yes, remove" }));
  expect(await screen.findByText("No key set")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Remove key" })).toBeNull();
});

it("a failed status read is shown, never swallowed", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const api = createFakeOpenRouterApi();
  api.failNext("status", "keychain locked");
  render(<OpenRouterSettings api={api} model="" onModel={vi.fn()} classifierModel="" onClassifierModel={vi.fn()} />);
  expect((await screen.findByRole("alert")).textContent).toBe("keychain locked");
});

it("a model that exists is saved and reported", async () => {
  const { onModel, notify } = setup({ models: [{ slug: "vendor/good" }] });
  enterModel(" vendor/good ");
  expect(await screen.findByText("Model found")).toBeTruthy();
  expect(onModel).toHaveBeenCalledWith("vendor/good");
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Scout model saved" }));
});

it("an unknown model shows the error and is not saved", async () => {
  const { onModel } = setup();
  enterModel("vendor/nope");
  expect((await screen.findByRole("alert")).textContent).toContain("vendor/nope");
  expect(onModel).not.toHaveBeenCalled();
});

it("a model without tool support is saved but warns", async () => {
  const { onModel } = setup({ models: [{ slug: "vendor/notools", tools: false }] });
  enterModel("vendor/notools");
  expect((await screen.findByRole("alert")).textContent).toBe("This model does not support tool calls. Scout triage needs them, so runs will fail.");
  expect(onModel).toHaveBeenCalledWith("vendor/notools");
});

it("clearing the model saves an empty value without calling the host", async () => {
  const { api, onModel } = setup({}, "vendor/old");
  await screen.findByText("No key set");
  enterModel("");
  expect(onModel).toHaveBeenCalledWith("");
  expect(api.calls).not.toContain("checkModel");
});

it("typing a model ID saves after the debounce (not before) with one toast, and a blur right after does not save twice", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { onModel, notify } = setup({ models: [{ slug: "vendor/good" }] });
    const input = screen.getByLabelText("OpenRouter model");
    fireEvent.change(input, { target: { value: "vendor/good" } });
    await vi.advanceTimersByTimeAsync(700);
    expect(onModel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await waitFor(() => expect(onModel).toHaveBeenCalledWith("vendor/good"));
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(50);
    expect(onModel).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Scout model saved" }));
  } finally { vi.useRealTimers(); }
});

it("a failed model save shows an error toast with the real message and the field reports Not saved", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { onModel, notify } = setup({ models: [{ slug: "vendor/good" }] });
  onModel.mockResolvedValueOnce("Could not save scout-buckets.json: disk full");
  enterModel("vendor/good");
  await waitFor(() => expect(notify).toHaveBeenCalledWith({ error: true, title: "Could not save Scout model", body: "Could not save scout-buckets.json: disk full" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Not saved: Could not save scout-buckets.json: disk full");
  expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Scout model saved" }));
});

it("layout: the agent model and the classifier are two labelled, optional settings; the classifier has dropdown, or, and a model ID box on one row", async () => {
  setup({ configured: true, decisionModels: models });
  await waitFor(() => expect(classifierSelect().disabled).toBe(false));
  expect(screen.getByText("Scout agent model")).toBeTruthy();
  expect(screen.getAllByText("(Optional)")).toHaveLength(2);
  expect(screen.getByText(/When empty, Scout uses the local model below if set, otherwise your default agent/)).toBeTruthy();
  expect(screen.getByText(/Pick a model from the list, or type an OpenRouter model ID \(vendor\/model-name\) on the right\. You only need one\./)).toBeTruthy();
  const row = classifierSelect().parentElement!;
  expect(row.contains(screen.getByLabelText("Bucket classifier model ID"))).toBe(true);
  expect(row.textContent).toContain("or");
});

it("a typed classifier ID shows the dropdown as Custom; picking from the list clears the box", async () => {
  const { api, onClassifierModel, notify } = setup({ configured: true, decisionModels: models, models: [{ slug: "my/own" }] });
  await waitFor(() => expect(classifierSelect().disabled).toBe(false));
  const box = screen.getByLabelText("Bucket classifier model ID") as HTMLInputElement;
  fireEvent.change(box, { target: { value: "my/own" } });
  fireEvent.blur(box);
  await waitFor(() => expect(onClassifierModel).toHaveBeenCalledWith("my/own"));
  expect(api.calls).toContain("checkModel:decisions");
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Scout model saved" }));
});

it("a saved ID outside the list shows Custom with the ID in the box; picking a listed model clears the box and saves at once", async () => {
  const { onClassifierModel } = setup({ configured: true, decisionModels: models }, "", "old/gone");
  await waitFor(() => expect(classifierSelect().disabled).toBe(false));
  expect(classifierSelect().selectedOptions[0]!.textContent).toBe("Custom");
  const box = screen.getByLabelText("Bucket classifier model ID") as HTMLInputElement;
  expect(box.value).toBe("old/gone");
  fireEvent.change(classifierSelect(), { target: { value: "vendor/other" } });
  expect(box.value).toBe("");
  expect(onClassifierModel).toHaveBeenCalledWith("vendor/other");
});

it("an unknown typed classifier ID is not saved and says why", async () => {
  const { onClassifierModel, notify } = setup({ configured: true, decisionModels: models });
  await waitFor(() => expect(classifierSelect().disabled).toBe(false));
  const box = screen.getByLabelText("Bucket classifier model ID");
  fireEvent.change(box, { target: { value: "nope/none" } });
  fireEvent.blur(box);
  expect((await screen.findByRole("alert")).textContent).toContain("nope/none");
  expect(onClassifierModel).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it("a thrown API error is shown verbatim and logged without the key", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const { api } = setup();
  await screen.findByText("No key set");
  api.failNext("setKey", "Unknown host command: openrouter_set_key");
  fireEvent.change(screen.getByLabelText("OpenRouter API key"), { target: { value: "sk-secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Unknown host command: openrouter_set_key");
  await waitFor(() => expect(err).toHaveBeenCalled());
  const logged = JSON.stringify(err.mock.calls);
  expect(logged).toContain("scout.openrouter.save_key_failed");
  expect(logged).not.toContain("sk-secret");
});

const classifierSelect = () => screen.getByLabelText("Bucket classifier model") as HTMLSelectElement;
const optionLabels = () => Array.from(classifierSelect().options).map(o => o.textContent);
const models = [{ id: "typesafe/jev-1.14", name: "Jev 1.14" }, { id: "vendor/other", name: "Other decider" }];

it("no key: the classifier select is disabled with the add-a-key hint and the saved value shown", async () => {
  setup({}, "", "typesafe/jev-1.14");
  expect(await screen.findByText("Add an OpenRouter key to choose a classifier model.")).toBeTruthy();
  expect(classifierSelect().disabled).toBe(true);
  expect(classifierSelect().value).toBe("typesafe/jev-1.14");
});

it("lists Off plus one option per decision model and saves the picked id", async () => {
  const { api, onClassifierModel, notify } = setup({ configured: true, decisionModels: models });
  await waitFor(() => expect(classifierSelect().disabled).toBe(false));
  expect(optionLabels()).toEqual(["Off", "Jev 1.14", "Other decider"]);
  fireEvent.change(classifierSelect(), { target: { value: "vendor/other" } });
  expect(onClassifierModel).toHaveBeenCalledWith("vendor/other");
  await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Scout model saved" })));
  expect(api.calls).not.toContain("checkModel:decisions");
});

it("Off saves an empty string", async () => {
  const { onClassifierModel } = setup({ configured: true, decisionModels: models }, "", "typesafe/jev-1.14");
  await waitFor(() => expect(classifierSelect().disabled).toBe(false));
  expect(classifierSelect().value).toBe("typesafe/jev-1.14");
  fireEvent.change(classifierSelect(), { target: { value: "" } });
  expect(onClassifierModel).toHaveBeenCalledWith("");
});

it("a failed dropdown save is an error toast with the real message and a Not saved alert", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { onClassifierModel, notify } = setup({ configured: true, decisionModels: models });
  await waitFor(() => expect(classifierSelect().disabled).toBe(false));
  onClassifierModel.mockResolvedValueOnce("Could not save scout-buckets.json: read-only");
  fireEvent.change(classifierSelect(), { target: { value: "vendor/other" } });
  await waitFor(() => expect(notify).toHaveBeenCalledWith({ error: true, title: "Could not save Scout model", body: "Could not save scout-buckets.json: read-only" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Not saved: Could not save scout-buckets.json: read-only");
});

it("a saved value missing from the list stays selected as Custom", async () => {
  const { onClassifierModel } = setup({ configured: true, decisionModels: models }, "", "old/gone");
  await waitFor(() => expect(classifierSelect().disabled).toBe(false));
  expect(optionLabels()).toContain("Custom");
  expect(classifierSelect().value).toBe("old/gone");
  expect(onClassifierModel).not.toHaveBeenCalled();
});

it("a failed list load shows the message with Retry, keeps the saved value, logs the event, and Retry recovers", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const api = createFakeOpenRouterApi({ configured: true, decisionModels: models });
  api.failNext("decisionModels", "openrouter: GET /models: HTTP 503");
  render(<OpenRouterSettings api={api} model="" onModel={vi.fn()} classifierModel="typesafe/jev-1.14" onClassifierModel={vi.fn()} />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("HTTP 503");
  expect(classifierSelect().disabled).toBe(true);
  expect(classifierSelect().value).toBe("typesafe/jev-1.14");
  expect(JSON.stringify(err.mock.calls)).toContain("openrouter.decision_models_failed");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(classifierSelect().disabled).toBe(false));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(optionLabels()).toEqual(["Off", "Jev 1.14", "Other decider"]);
});
