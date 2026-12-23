import { describe, expect, it } from "vitest";
import { autoResumeTargets, launchErrorMessage, restartDoneNotice, restartFailedNotice, restartingNotice, sessionRestartDoneNotice, sessionRestartFailedNotice } from "./host-update";

describe("launchErrorMessage", () => {
  it("explains host-rejected options while an update is pending", () => {
    expect(launchErrorMessage("Unsupported reasoning effort", { host_update_pending: true })).toBe(
      'Unsupported reasoning effort. The background host has not restarted since the last update, so this option is not available yet. Use "Restart now" in the update banner.',
    );
    expect(launchErrorMessage("Invalid model configuration", { host_update_pending: true })).toContain("Restart now");
  });
  it("leaves unrelated errors unchanged while an update is pending", () => {
    expect(launchErrorMessage("Network down", { host_update_pending: true })).toBe("Network down");
  });
  it("leaves errors unchanged when no update is pending", () => {
    expect(launchErrorMessage("Unsupported reasoning effort", { host_update_pending: false })).toBe("Unsupported reasoning effort");
    expect(launchErrorMessage("Unsupported reasoning effort", null)).toBe("Unsupported reasoning effort");
  });
});

describe("restart banners", () => {
  it("announces automatic resume while restarting", () => {
    expect(restartingNotice(3)).toBe("Restarting… 3 threads will resume automatically.");
    expect(restartingNotice(1)).toBe("Restarting… 1 thread will resume automatically.");
    expect(restartingNotice(0)).toBe("Restarting…");
  });
  it("reports resumed counts and names failures", () => {
    expect(restartDoneNotice(3, 0)).toBe("Restarted. Resumed 3 threads.");
    expect(restartDoneNotice(0, 0)).toBe("Restarted.");
    expect(restartDoneNotice(6, 1)).toBe("Restarted. Resumed 6 threads, 1 failed to resume — open it to retry.");
    expect(restartDoneNotice(5, 2)).toContain("2 failed to resume — open them to retry");
  });
  it("shows the real reason on failure", () => {
    expect(restartFailedNotice("Background host did not start.")).toBe("Restart failed: Background host did not start.");
  });
  it("auto-resume skips archived, deleted and carried-request threads", () => {
    const sessions = [
      { id: "a" }, { id: "b", archived: true }, { id: "c", deleted_at: 5 }, { id: "d", pending: "card" }, { id: "e" },
    ];
    expect(autoResumeTargets(["a", "b", "c", "d"], sessions, p => p === "card").map(s => s.id)).toEqual(["a"]);
  });
});

describe("login-session restart notices", () => {
  it("says why Freddai restarted and that threads were resumed", () => {
    expect(sessionRestartDoneNotice(0, 0)).toBe("macOS started a new login session, so Freddai restarted its background service.");
    expect(sessionRestartDoneNotice(1, 0)).toBe("macOS started a new login session, so Freddai restarted its background service. Running thread was resumed.");
    expect(sessionRestartDoneNotice(3, 0)).toBe("macOS started a new login session, so Freddai restarted its background service. Running threads were resumed.");
  });
  it("names threads that failed to resume", () => {
    expect(sessionRestartDoneNotice(2, 1)).toContain("1 failed to resume — open it to retry");
  });
  it("shows the error on failure", () => {
    const text = sessionRestartFailedNotice("The old host could not be terminated.");
    expect(text).toContain("could not restart its background service: The old host could not be terminated.");
  });
});
