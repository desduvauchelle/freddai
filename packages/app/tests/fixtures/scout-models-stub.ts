const entries = [{ path: "tone/SKILL.md", name: "SKILL.md", kind: "file", size: 1024, mtime: 1 }];
(window as any).__TAURI_INTERNALS__ = { invoke: async (cmd: string) => {
  if (cmd === "scout_skill_list") return JSON.stringify({ dir: "/data/tone", exists: true, entries });
  if (cmd === "scout_skill_read_text") return "# Tone\nWrite short replies.";
  return "{}";
}, transformCallback: () => 0, metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } }, plugins: {} };
