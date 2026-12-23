/**
 * Files picked during a call (the phone's "+" button): they upload at once, wait as chips, and go with the NEXT turn the controller sends,
 * exactly like a typed message with attachments. An attachment alone never sends a turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ATTACH_WAIT_MS, VoiceCallController, type CallEvent, type CallFile, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { Attachment } from "./types";
import type { LocalVoiceStatus } from "./localVoice";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const ready: LocalVoiceStatus = { enabled: true, setup: "ready", setupStep: null, setupError: null, voice: { id: "v", name: "Mac voice", attribution: "" }, voices: [], engine: "ready", engineError: null };
const file = (name: string): CallFile => ({ path: `/tmp/freddai-attachments/${name}/${name}.png`, name: `${name}.png`, mime: "image/png", bytes: 1234 });
const uploaded = (name: string): Attachment => ({ id: `att-${name}`, name: `${name}.png`, bytes: 1234, mime: "image/png", sha256: `sha-${name}` });

type Upload = { file: CallFile; progress: (percent: number) => void; resolve: () => void; reject: (error: Error) => void };

function setup() {
  let handler: (e: CallEvent) => void = () => {};
  const local = { status: vi.fn(async () => ready), warm: vi.fn(async () => {}), speak: vi.fn(async () => {}), finish: vi.fn(async () => {}), stop: vi.fn(async () => {}), release: vi.fn(async () => {}) };
  const io: CallIo = {
    duplex: true,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    local,
  };
  const uploads: Upload[] = [];
  const discarded: CallFile[][] = [];
  const thread: CallThread = {
    isBusy: () => false, stopTurn: vi.fn(async () => {}),
    sendText: vi.fn(async (_text: string, _attachments?: Attachment[]) => {}),
    uploadAttachment: vi.fn((f, progress) => new Promise<Attachment>((resolve, reject) => {
      uploads.push({ file: f, progress, resolve: () => resolve(uploaded(f.name.replace(/\.png$/, ""))), reject });
    })),
    discardAttachments: vi.fn(files => { discarded.push([...files]); }),
  };
  const c = new VoiceCallController(io, () => thread, { speak: true, mode: "queue", local: true });
  const emit = (e: CallEvent) => handler(e);
  const phrase = async (text: string, speechMs = 1500, transcribeMs = 800) => {
    emit({ type: "speech-start" });
    emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(speechMs);
    emit({ type: "segment-end" });
    emit({ type: "state", state: "transcribing" });
    await vi.advanceTimersByTimeAsync(transcribeMs);
    emit({ type: "segment", text });
    emit({ type: "state", state: "listening" });
  };
  const calls = () => (thread.sendText as ReturnType<typeof vi.fn>).mock.calls as [string, Attachment[] | undefined][];
  return { c, io, thread, uploads, discarded, emit, phrase, calls };
}
type T = ReturnType<typeof setup>;

async function started(): Promise<T> {
  const t = setup();
  await t.c.begin();
  t.emit({ type: "state", state: "listening" });
  return t;
}
const names = (t: T) => t.c.getSnapshot().attachments?.map(a => `${a.name}:${a.state}`) ?? [];

describe("call attachments", () => {
  let info: { mock: { calls: unknown[][] }; mockRestore(): void };
  const logged = (event: string) => info.mock.calls.map(c => String(c[0])).filter(line => line.startsWith(`${event} `));
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); info = vi.spyOn(console, "info").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); info.mockRestore(); });

  it("a pending attachment goes with the next spoken turn, with the voice-call suffix, and the chip clears", async () => {
    const t = await started();
    t.c.attachFiles([file("photo")]);
    expect(names(t)).toEqual(["photo.png:uploading"]);
    t.uploads[0].progress(40);
    expect(t.c.getSnapshot().attachments?.[0].progress).toBe(40);
    t.uploads[0].resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(names(t)).toEqual(["photo.png:ready"]);
    await t.phrase("check out this image, can we make it happen?");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toHaveLength(1);
    const [text, attachments] = t.calls()[0];
    expect(text).toContain("check out this image, can we make it happen?");
    expect(text).toContain(VOICE_CALL_SUFFIX);
    expect(attachments).toEqual([uploaded("photo")]);
    expect(names(t)).toEqual([]);
    expect(t.discarded.flat().map(f => f.path)).toEqual([file("photo").path]);
    expect(logged("call.attachment_sent")).toHaveLength(1);
    // The next turn carries nothing: sendText is called with the text alone, like any turn without files.
    await t.phrase("and a second thought");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toHaveLength(2);
    expect(t.calls()[1]).toHaveLength(1);
  });

  it("attaching in the middle of an utterance sends the file with that utterance's turn", async () => {
    const t = await started();
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(1000);
    t.c.attachFiles([file("midway")]);
    t.uploads[0].resolve();
    await vi.advanceTimersByTimeAsync(500);
    t.emit({ type: "segment-end" });
    t.emit({ type: "state", state: "transcribing" });
    await vi.advanceTimersByTimeAsync(800);
    t.emit({ type: "segment", text: "this one right here" });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toHaveLength(1);
    expect(t.calls()[0][1]).toEqual([uploaded("midway")]);
  });

  it("holds a ready turn while the upload runs ('Attaching…'), then sends it with the file", async () => {
    const t = await started();
    t.c.attachFiles([file("big")]);
    await t.phrase("here is the big one");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toHaveLength(0);
    expect(t.c.getSnapshot().attaching).toBe(true);
    t.uploads[0].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls()).toHaveLength(1);
    expect(t.calls()[0][1]).toEqual([uploaded("big")]);
    expect(t.c.getSnapshot().attaching).toBe(false);
    expect(names(t)).toEqual([]);
  });

  it(`after ${ATTACH_WAIT_MS / 1000} s the turn goes without the unfinished file, which stays pending with a notice and a call.attachment_upload_slow event; the next turn does not wait again`, async () => {
    const t = await started();
    t.c.attachFiles([file("stuck")]);
    await t.phrase("please look at this");
    await vi.advanceTimersByTimeAsync(ATTACH_WAIT_MS - 3000);
    expect(t.calls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(8000);
    expect(t.calls()).toHaveLength(1);
    expect(t.calls()[0][0]).toContain("please look at this");
    expect(t.calls()[0]).toHaveLength(1); // sent without any attachment argument
    const snap = t.c.getSnapshot();
    expect(names(t)).toEqual(["stuck.png:uploading"]);
    expect(snap.notice).toMatch(/stuck\.png.*still uploading/);
    expect(snap.attachmentError).toMatch(/stuck\.png is still uploading/);
    expect(snap.attaching).toBe(false);
    const slow = logged("call.attachment_upload_slow");
    expect(slow).toHaveLength(1);
    expect(slow[0]).toContain('"name":"stuck.png"');
    // Never dropped: it goes with the next turn once it finishes (and the next turn does not wait for it again).
    await t.phrase("another thing");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toHaveLength(2);
    expect(t.calls()[1]).toHaveLength(1);
    t.uploads[0].resolve(); await vi.advanceTimersByTimeAsync(0);
    await t.phrase("third thing");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toHaveLength(3);
    expect(t.calls()[2][1]).toEqual([uploaded("stuck")]);
    expect(names(t)).toEqual([]);
  });

  it("Just listen: the manual Send carries the pending attachment, nothing goes before it", async () => {
    const t = await started();
    t.c.setListenOnly(true, "companion");
    t.c.attachFiles([file("note")]);
    t.uploads[0].resolve(); await vi.advanceTimersByTimeAsync(0);
    await t.phrase("first listen phrase");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toHaveLength(0);
    expect(names(t)).toEqual(["note.png:ready"]);
    t.c.setListenOnly(false, "companion"); // Send
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls()).toHaveLength(1);
    expect(t.calls()[0][0]).toContain("first listen phrase");
    expect(t.calls()[0][1]).toEqual([uploaded("note")]);
    expect(names(t)).toEqual([]);
  });

  it("Just listen Send waits for a still-uploading file too", async () => {
    const t = await started();
    t.c.setListenOnly(true, "companion");
    await t.phrase("listen phrase one");
    t.c.attachFiles([file("slow")]);
    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.calls()).toHaveLength(0);
    t.uploads[0].resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(t.calls()).toHaveLength(1);
    expect(t.calls()[0][1]).toEqual([uploaded("slow")]);
  });

  it("a failed send keeps the attachments pending; the retry sends them", async () => {
    const t = await started();
    t.c.attachFiles([file("keep")]);
    t.uploads[0].resolve(); await vi.advanceTimersByTimeAsync(0);
    vi.mocked(t.thread.sendText).mockRejectedValueOnce(new Error("offline"));
    await t.phrase("this send will fail");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toHaveLength(1);
    expect(t.c.getSnapshot().error).toMatch(/Could not send speech/);
    expect(names(t)).toEqual(["keep.png:ready"]);
    expect(t.discarded).toHaveLength(0);
    expect(logged("call.attachment_send_failed")).toHaveLength(1);
    t.c.retryFailed();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls()).toHaveLength(2);
    expect(t.calls()[1][1]).toEqual([uploaded("keep")]);
    expect(names(t)).toEqual([]);
  });

  it("an attachment alone never sends a turn", async () => {
    const t = await started();
    t.c.attachFiles([file("alone")]);
    t.uploads[0].resolve(); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.calls()).toHaveLength(0);
    expect(names(t)).toEqual(["alone.png:ready"]);
    expect(t.c.getSnapshot().attaching).toBe(false);
  });

  it("an upload failure is loud: failed chip, error line, structured event; retry works; the turn is not blocked by it", async () => {
    const t = await started();
    t.c.attachFiles([file("bad")]);
    t.uploads[0].reject(new Error("Mac unreachable"));
    await vi.advanceTimersByTimeAsync(0);
    expect(names(t)).toEqual(["bad.png:failed"]);
    expect(t.c.getSnapshot().attachmentError).toMatch(/Couldn't upload bad\.png: Mac unreachable/);
    expect(logged("call.attachment_upload_failed")).toHaveLength(1);
    await t.phrase("go on without it");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()).toHaveLength(1);
    expect(t.calls()[0]).toHaveLength(1);
    expect(names(t)).toEqual(["bad.png:failed"]); // still there, still retryable
    t.c.retryAttachment(file("bad").path);
    expect(names(t)).toEqual(["bad.png:uploading"]);
    expect(t.c.getSnapshot().attachmentError).toBeNull();
    t.uploads[1].resolve(); await vi.advanceTimersByTimeAsync(0);
    await t.phrase("now with it");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()[1][1]).toEqual([uploaded("bad")]);
  });

  it("removing a chip discards its tmp copy and it is not sent", async () => {
    const t = await started();
    t.c.attachFiles([file("oops"), file("keeper")]);
    t.uploads[0].resolve(); t.uploads[1].resolve(); await vi.advanceTimersByTimeAsync(0);
    t.c.removeAttachment(file("oops").path);
    expect(t.discarded.flat().map(f => f.name)).toEqual(["oops.png"]);
    await t.phrase("only the keeper");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls()[0][1]).toEqual([uploaded("keeper")]);
  });

  it("files attached when no call is active are refused loudly, not queued", async () => {
    const t = setup();
    t.c.attachFiles([file("early")]);
    expect(t.thread.uploadAttachment).not.toHaveBeenCalled();
    expect(logged("call.attachment_ignored")).toHaveLength(1);
  });

  it("hanging up with unsent files discards them by name in the log and says so", async () => {
    const t = await started();
    t.c.attachFiles([file("left")]);
    await t.c.end("user");
    expect(logged("call.attachment_discarded")[0]).toContain("left.png");
    expect(t.c.getSnapshot().notice).toMatch(/1 attached file was not sent/);
    expect(t.discarded.flat().map(f => f.name)).toEqual(["left.png"]);
  });
});
