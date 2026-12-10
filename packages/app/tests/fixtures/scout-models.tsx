import "./scout-models-stub";
import { createRoot } from "react-dom/client";
import { useState } from "react";
import "@freddai/ui/styles.css";
import "../../src/desktop/desktop.css";
import "../../src/desktop/scout/scout-shell.css";
import "../../src/desktop/scout/rules/rules.css";
import { RulesBucketEditor } from "../../src/desktop/scout/rules/RulesBucketEditor";
import { ScoutModelPickerContext } from "../../src/desktop/scout/rules/ModelListField";
import { fixtureState } from "../../src/desktop/scout/fixture";
import { setAccountUsage } from "../../src/desktop/useAccountUsage";
import type { Account } from "../../src/desktop/types";
import type { Bucket } from "../../src/desktop/scout/types";

const claude: Account = { id: "c1", name: "Work", provider: "claude", color: "#d99573" };
const codex: Account = { id: "x1", name: "Personal", provider: "codex", color: "#59b99a" };
const reset = Date.now() / 1000 + 18 * 3600;
setAccountUsage("c1", () => ({ usage: { checked_at: Date.now(), windows: [{ label: "Weekly", window: "weekly", used_percent: 94, resets_at: reset }] } }));
setAccountUsage("x1", () => ({ usage: { checked_at: Date.now(), windows: [{ label: "Weekly", window: "weekly", used_percent: 30, resets_at: reset }] } }));

const count = new URLSearchParams(location.search).get("n") ?? "2";
const base = fixtureState().buckets.buckets[0];
const models = [{ agent: "c1", model: "freddai-level:smart", effort: "default" }, { agent: "x1", model: "freddai-level:normal", effort: "default" }, { agent: "x1", model: "sol", effort: "high" }].slice(0, Number(count));
const initial: Bucket = { ...base, enabled: true, steps: [{ id: "s1", kind: "use_skill", label: "Use skill", tool: "Skill", skillName: "tone", ...(models.length ? { models } : {}) }] };
function Fixture() {
  const [b, setB] = useState(initial);
  return <ScoutModelPickerContext.Provider value={{ accounts: [claude, codex], native: false }}>
    <main className="scout-app" style={{ padding: 16, maxWidth: 760 }}><RulesBucketEditor state={fixtureState()} bucket={b} onChange={setB} onApprove={() => {}} onDismiss={() => {}} accounts={[claude, codex]} /></main>
  </ScoutModelPickerContext.Provider>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
