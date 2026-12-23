import { invoke } from "@tauri-apps/api/core";

export type WindowStatus = { enabled: boolean; pending?: boolean; notice?: string };

/** Only opaque handles enter JS. Never wait for a capture on the speech or dispatch path. */
export class CallWindow {
  private grant = "";
  private epoch = 0;
  private frame?: { onset: number; token?: string };
  constructor(private publish: (status: WindowStatus) => void) {}

  async enable() {
    const epoch = ++this.epoch;
    this.publish({ enabled: false, pending: true });
    try {
      const grant = await invoke<string>("call_window", { action: "enable", grant: crypto.randomUUID() });
      if (epoch !== this.epoch) {
        if (grant) await this.revoke(grant);
        return;
      }
      this.grant = grant;
      this.publish({ enabled: !!grant });
    } catch (error) {
      if (epoch === this.epoch) this.problem(error);
    }
  }

  private problem(error: unknown) {
    console.warn("call_window.unavailable", String(error));
    this.publish({ enabled: !!this.grant, notice: String(error) });
  }

  private async revoke(grant: string) {
    try { await invoke("call_window", { action: "disable", grant }); }
    catch (error) { this.problem(error); }
  }

  disable() {
    ++this.epoch;
    const grant = this.grant;
    this.grant = "";
    this.frame = undefined;
    this.publish({ enabled: false });
    if (grant) void this.revoke(grant);
  }

  discard() { this.frame = undefined; }

  start(onset: number) {
    if (!this.grant) return;
    const frame: NonNullable<typeof this.frame> = { onset };
    this.frame = frame;
    this.publish({ enabled: true, notice: "Capturing…" });
    void invoke<string>("call_window", { action: "capture", grant: this.grant, onset }).then(token => {
      if (this.frame !== frame) return;
      frame.token = token;
      this.publish({ enabled: true, notice: "Window ready for this turn" });
    }, error => {
      if (this.frame !== frame) return;
      this.discard();
      this.problem(error);
    });
  }

  take(onset?: number) {
    const frame = this.frame;
    this.discard();
    if (!frame || !this.grant) return;
    if (!frame.token || frame.onset !== onset || Date.now() - frame.onset > 30_000) {
      this.publish({ enabled: true, notice: "Window skipped · late or expired" });
      return;
    }
    this.publish({ enabled: true });
    return frame.token;
  }
}
