import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
const listenMock = vi.fn(async (..._args: unknown[]) => () => {});
vi.mock("@tauri-apps/api/event", () => ({ listen: (...args: unknown[]) => listenMock(...args) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
import { VoiceSettings } from "./VoiceSettings";
import { localVoice } from "./localVoice";

const model = (over: object) => ({ id: "m", name: "Base", description: "Fast", languageLabel: "Multilingual", sizeBytes: 574_000_000, recommended: false, quality: 3, speed: 4, installed: false, download: null, ...over });
const status = (over: object = {}) => ({ enabled: false, activeModel: null, shortcut: "AltRight", language: "auto", removeFillerWords: true, ready: false, recording: false, models: [model({})], ...over });
beforeEach(() => { invoke.mockReset(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); });
afterEach(cleanup);

it("explains the browser preview", () => {
  render(<VoiceSettings native={false} />);
  expect(screen.getByText("Voice dictation needs the Mac app.")).toBeTruthy();
  expect(invoke).not.toHaveBeenCalled();
});
it("disables the toggle with a hint until a model is installed", async () => {
  invoke.mockResolvedValue(status());
  render(<VoiceSettings native />);
  await screen.findByText("Base");
  expect((screen.getByRole("switch", { name: "Enable voice dictation" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("Download a model first")).toBeTruthy();
  expect(screen.getByText("574 MB", { exact: false })).toBeTruthy();
});
it("shows download progress with a cancel button", async () => {
  invoke.mockResolvedValue(status({ models: [model({ download: { downloadedBytes: 250, totalBytes: 1000, error: null } })] }));
  render(<VoiceSettings native />);
  expect(await screen.findByText("25% downloaded")).toBeTruthy();
  invoke.mockResolvedValue(status());
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(invoke).toHaveBeenCalledWith("voice_cancel_download", { id: "m" });
});
it("offers Use this model, Active and confirmed Remove", async () => {
  invoke.mockResolvedValue(status({ activeModel: "a", models: [model({ id: "a", name: "Active one", installed: true }), model({ id: "b", name: "Other", installed: true, recommended: true })] }));
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<VoiceSettings native />);
  await screen.findByText("Other");
  expect(screen.getByText("Active")).toBeTruthy();
  expect(screen.getByText("Recommended")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Use this model" }));
  expect(invoke).toHaveBeenCalledWith("voice_update_settings", { settings: { activeModel: "b" } });
  await userEvent.click(screen.getAllByRole("button", { name: "Remove" })[1]);
  expect(invoke).toHaveBeenCalledWith("voice_delete_model", { id: "b" });
});
it("shows invoke errors and download errors with Retry", async () => {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "voice_download_model") throw "network down";
    return status({ models: [model({ download: { downloadedBytes: 0, totalBytes: 10, error: "checksum mismatch" } })] });
  });
  render(<VoiceSettings native />);
  expect(await screen.findByText("Download failed: checksum mismatch")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.getByText("network down")).toBeTruthy());
});

it("defaults filler removal on and saves the opt-out", async () => {
  invoke.mockImplementation(async (command: string) => status({ removeFillerWords: command !== "voice_update_settings" }));
  render(<VoiceSettings native />);
  await screen.findByText("Base");
  expect(screen.getByRole("switch", { name: "Remove filler words" }).getAttribute("aria-checked")).toBe("true");
  await userEvent.click(screen.getByRole("switch", { name: "Remove filler words" }));
  expect(invoke).toHaveBeenCalledWith("voice_update_settings", { settings: { removeFillerWords: false } });
  await waitFor(() => expect(screen.getByRole("switch", { name: "Remove filler words" }).getAttribute("aria-checked")).toBe("false"));
});
it("offers No shortcut and saves the None sentinel", async () => {
  invoke.mockResolvedValue(status({ enabled: true }));
  render(<VoiceSettings native />);
  await screen.findByText("Base");
  expect(screen.getByRole("option", { name: "No shortcut" })).toBeTruthy();
  await userEvent.selectOptions(screen.getByLabelText("Hold to talk"), "None");
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("voice_update_settings", { settings: { shortcut: "None" } }));
});
it("shows a quality and a speed meter on every model row", async () => {
  invoke.mockResolvedValue(status({ models: [
    model({ id: "a", name: "Turbo", quality: 5, speed: 4 }),
    model({ id: "b", name: "Tiny", quality: 2, speed: 5 }),
  ] }));
  render(<VoiceSettings native />);
  await screen.findByText("Turbo");
  const rows = screen.getAllByRole("listitem");
  expect(within(rows[0]).getByRole("img", { name: "Quality 5 of 5" })).toBeTruthy();
  expect(within(rows[0]).getByRole("img", { name: "Speed 4 of 5" })).toBeTruthy();
  expect(within(rows[1]).getByRole("img", { name: "Quality 2 of 5" })).toBeTruthy();
  expect(within(rows[1]).getByRole("img", { name: "Speed 5 of 5" })).toBeTruthy();
  expect(rows[1].querySelectorAll('.voice-meter-segments i[data-filled="true"]')).toHaveLength(7);
});

it("disables the language dropdown and says why when the active model is Parakeet", async () => {
  invoke.mockResolvedValue(status({ activeModel: "p3", models: [model({ id: "p3", name: "Parakeet v3", installed: true, appliesLanguage: false, engine: "parakeet" })] }));
  render(<VoiceSettings native />);
  await screen.findByText("Parakeet v3");
  expect((screen.getByLabelText("Language") as HTMLSelectElement).disabled).toBe(true);
  expect(screen.getByText(/detects the language itself/)).toBeTruthy();
});
it("states English only for Parakeet v2 and keeps the language dropdown on for Whisper", async () => {
  invoke.mockResolvedValue(status({ activeModel: "p2", models: [model({ id: "p2", name: "Parakeet v2 (English only)", languageLabel: "English only", installed: true, appliesLanguage: false })] }));
  const { unmount } = render(<VoiceSettings native />);
  await screen.findByText("Parakeet v2 (English only)");
  expect(screen.getByText(/only transcribes English/)).toBeTruthy();
  unmount();
  invoke.mockResolvedValue(status({ activeModel: "w", models: [model({ id: "w", name: "Whisper Turbo", installed: true, appliesLanguage: true })] }));
  render(<VoiceSettings native />);
  await screen.findByText("Whisper Turbo");
  expect((screen.getByLabelText("Language") as HTMLSelectElement).disabled).toBe(false);
});
it("says a retired model is no longer offered, highlights the recommended one, and lists leftovers as removable", async () => {
  invoke.mockResolvedValue(status({
    activeModel: "whisper-base", retiredModel: "whisper-base", modelNotice: "whisper-base is no longer offered, choose a model",
    leftoverModels: [{ id: "whisper-base", sizeBytes: 147_951_465 }],
    models: [model({ id: "parakeet-v3", name: "Parakeet v3", recommended: true })],
  }));
  render(<VoiceSettings native />);
  expect((await screen.findByRole("alert")).textContent).toBe("whisper-base is no longer offered, choose a model");
  expect(screen.getByText("Recommended: choose this one")).toBeTruthy();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  invoke.mockResolvedValue(status());
  await userEvent.click(screen.getByRole("button", { name: "Remove whisper-base" }));
  expect(invoke).toHaveBeenCalledWith("voice_delete_model", { id: "whisper-base" });
});

const localStatus = (over: object = {}) => ({ enabled: false, setup: "ready", setupStep: null, setupError: null, voice: { id: "v1", name: "Ada", attribution: "Voice by Ada, CC-BY 4.0" }, voices: [{ id: "v1", name: "Ada", attribution: "Voice by Ada, CC-BY 4.0" }], engine: "stopped", engineError: null, ...over });
const withLocal = (local: object | (() => never)) => invoke.mockImplementation(async (cmd: string) => {
  if (cmd === "voice_local_status") { if (typeof local === "function") return local(); return local; }
  return status();
});

describe("Local voice settings", () => {
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
  it("is off by default and the switch enables it through voice_local_set_enabled", async () => {
    withLocal(localStatus());
    render(<VoiceSettings native />);
    const sw = await screen.findByRole("switch", { name: "Speak replies with a local voice" }) as HTMLButtonElement;
    await waitFor(() => expect(sw.disabled).toBe(false));
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/nothing is sent to the cloud/)).toBeTruthy();
    await userEvent.click(sw);
    expect(invoke).toHaveBeenCalledWith("voice_local_set_enabled", { enabled: true });
  });
  it("has an Acknowledgement sound switch: on by default, persisted under freddai.call.ackCue", async () => {
    localStorage.removeItem("freddai.call.ackCue");
    withLocal(localStatus());
    render(<VoiceSettings native />);
    const sw = await screen.findByRole("switch", { name: "Acknowledgement sound" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(sw);
    expect(localStorage.getItem("freddai.call.ackCue")).toBe("false");
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(sw);
    expect(localStorage.getItem("freddai.call.ackCue")).toBe("true");
  });
  it("cannot be switched on while setup is missing and offers Set up", async () => {
    withLocal(localStatus({ setup: "missing", voice: null, voices: [] }));
    render(<VoiceSettings native />);
    const sw = await screen.findByRole("switch", { name: "Speak replies with a local voice" }) as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(screen.getAllByText("Set up the voice engine first.").length).toBeGreaterThan(0);
    expect(screen.getByText(/downloads about 4 GB/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(invoke).toHaveBeenCalledWith("voice_local_setup");
  });
  it("shows the install step while installing", async () => {
    withLocal(localStatus({ setup: "installing", setupStep: "Downloading model 40%", voice: null, voices: [] }));
    render(<VoiceSettings native />);
    expect(await screen.findByText(/Downloading model 40%/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Set up" })).toBeNull();
  });
  it("shows the full setup error with Retry", async () => {
    withLocal(localStatus({ setup: "failed", setupError: "pip failed: no space left on device (28)", voice: null, voices: [] }));
    render(<VoiceSettings native />);
    expect(await screen.findByText("Setup failed: pip failed: no space left on device (28)")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(invoke).toHaveBeenCalledWith("voice_local_setup");
  });
  it("says what is missing when ready but no voice exists", async () => {
    withLocal(localStatus({ voice: null, voices: [] }));
    render(<VoiceSettings native />);
    expect(await screen.findByText("Choose a voice first.")).toBeTruthy();
    expect((screen.getByRole("switch", { name: "Speak replies with a local voice" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Test voice" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("shows Ready, the voice attribution and the fixed model credit", async () => {
    withLocal(localStatus());
    render(<VoiceSettings native />);
    expect(await screen.findByText("Ready")).toBeTruthy();
    expect(screen.getByText("Voice by Ada, CC-BY 4.0")).toBeTruthy();
    expect(screen.getByText("Speech model: Qwen3-TTS (Apache-2.0), run with mlx-audio.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Test voice" }) as HTMLButtonElement).disabled).toBe(false);
  });
  it("selects between several voices", async () => {
    const voices = [{ id: "v1", name: "Ada", attribution: "A" }, { id: "v2", name: "Bo", attribution: "B" }];
    withLocal(localStatus({ voices }));
    render(<VoiceSettings native />);
    await userEvent.click(await screen.findByRole("radio", { name: "Bo" }));
    expect(invoke).toHaveBeenCalledWith("voice_local_select_voice", { id: "v2" });
  });
  it("imports a voice with the exact transcript, name and attribution", async () => {
    withLocal(localStatus({ voice: null, voices: [] }));
    render(<VoiceSettings native />);
    await userEvent.click(await screen.findByRole("button", { name: "Add voice…" }));
    const submit = screen.getByRole("button", { name: "Add voice" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText("Voice sample (.wav)"), "/tmp/a.wav");
    await userEvent.type(screen.getByLabelText("Exact transcript of the sample"), "Hello there.");
    await userEvent.type(screen.getByLabelText("Name"), "Ada");
    await userEvent.type(screen.getByLabelText("Credit / attribution"), "Ada, CC-BY");
    await userEvent.click(submit);
    expect(invoke).toHaveBeenCalledWith("voice_local_import_voice", { wavPath: "/tmp/a.wav", transcript: "Hello there.", name: "Ada", attribution: "Ada, CC-BY" });
  });
  it("Test voice warms, speaks one sentence, finishes and releases after tts-end", async () => {
    withLocal(localStatus());
    let ended!: () => void;
    listenMock.mockImplementation(async (event: unknown, handler: unknown) => { if (event === "voice-tts://end") ended = handler as () => void; return () => {}; });
    render(<VoiceSettings native />);
    await userEvent.click(await screen.findByRole("button", { name: "Test voice" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("voice_local_finish", expect.anything()));
    const speak = invoke.mock.calls.find(c => c[0] === "voice_local_speak")![1] as { utterance: string; seq: number; text: string };
    expect(speak).toMatchObject({ seq: 0, text: "Hello, this is the voice Freddai will use." });
    expect(invoke).not.toHaveBeenCalledWith("voice_local_release");
    ended();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("voice_local_release"));
    const order = invoke.mock.calls.map(c => c[0]).filter(c => /warm|speak|finish|release/.test(c as string));
    expect(order).toEqual(["voice_local_warm", "voice_local_speak", "voice_local_finish", "voice_local_release"]);
  });
  it("shows a Test voice failure and still releases", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_local_status") return localStatus();
      if (cmd === "voice_local_warm") throw "model failed to load: out of memory";
      return status();
    });
    render(<VoiceSettings native />);
    await userEvent.click(await screen.findByRole("button", { name: "Test voice" }));
    expect(await screen.findByText("Local voice: model failed to load: out of memory")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("voice_local_release");
  });
  it("reports unavailable instead of throwing where the commands do not exist", async () => {
    withLocal(() => { throw new Error("Command voice_local_status not found"); });
    render(<VoiceSettings native />);
    expect(await screen.findByText("Local voice is not available in this build.")).toBeTruthy();
    expect(localVoice.getSnapshot().available).toBe(false);
  });
});

describe("call debug recording", () => {
  it("reflects the status and sends callDebug when toggled", async () => {
    invoke.mockResolvedValue(status({ callDebug: false }));
    render(<VoiceSettings native />);
    const toggle = await screen.findByRole("switch", { name: "Call debug recording" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(toggle);
    expect(invoke).toHaveBeenCalledWith("voice_update_settings", { settings: { callDebug: true } });
  });
  it("shows the toggle on when the Mac has it on", async () => {
    invoke.mockResolvedValue(status({ callDebug: true }));
    render(<VoiceSettings native />);
    expect((await screen.findByRole("switch", { name: "Call debug recording" })).getAttribute("aria-checked")).toBe("true");
  });
  it("opens the debug folder", async () => {
    invoke.mockResolvedValue(status());
    render(<VoiceSettings native />);
    await userEvent.click(await screen.findByRole("button", { name: "Open debug folder" }));
    expect(invoke).toHaveBeenCalledWith("call_debug_open_folder");
  });
  it("asks before deleting all recordings and reports the count", async () => {
    invoke.mockImplementation(async (cmd: string) => cmd === "call_debug_delete_all" ? { deleted: 3 } : status());
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<VoiceSettings native />);
    const button = await screen.findByRole("button", { name: "Delete all recordings" });
    await userEvent.click(button);
    expect(confirm).toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("call_debug_delete_all");
    confirm.mockReturnValue(true);
    await userEvent.click(button);
    expect(invoke).toHaveBeenCalledWith("call_debug_delete_all");
    expect(await screen.findByText("Deleted 3 recordings.")).toBeTruthy();
  });
  it("shows a failing debug command loudly", async () => {
    invoke.mockImplementation(async (cmd: string) => { if (cmd === "call_debug_open_folder") throw "no folder"; return status(); });
    render(<VoiceSettings native />);
    await userEvent.click(await screen.findByRole("button", { name: "Open debug folder" }));
    await waitFor(() => expect(screen.getByText("no folder")).toBeTruthy());
  });
});
