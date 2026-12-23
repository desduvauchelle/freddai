import "./scout-models-stub";
import { createRoot } from "react-dom/client";
import { useState } from "react";
import "@freddai/ui/styles.css";
import "../../src/desktop/desktop.css";
import "../../src/appearance/appearance.css";
import "../../src/desktop/scout/scout-shell.css";
import "../../src/desktop/scout/rules/rules.css";
import { RulesBucketEditor } from "../../src/desktop/scout/rules/RulesBucketEditor";
import { fixtureState } from "../../src/desktop/scout/fixture";
import type { Bucket } from "../../src/desktop/scout/types";

// ?dark=1 switches the theme; the toggle starts OFF so the driver has to click it.
if (new URLSearchParams(location.search).get("dark") === "1") { document.documentElement.classList.add("dark"); document.documentElement.dataset.freddaiAppearance = "dark"; }
else document.documentElement.dataset.freddaiAppearance = "light";

const base = fixtureState().buckets.buckets.find(b => b.id === "b-bug")!;
const initial: Bucket = {
  ...base, name: "Build failures", enabled: true, onlyAfterRead: undefined,
  whenText: "a CI run fails on main",
  conditions: { match: "all", rules: [
    { id: "c1", field: "from", op: "contains", value: "ci@example.com" },
    { id: "c2", field: "subject_body", op: "mentions", value: "build failed" },
  ] },
  steps: [
    { id: "s1", kind: "notify", label: "Notify me" },
    { id: "s2", kind: "feed", label: "Post to the Feed" },
    { id: "s3", kind: "archive", label: "Archive the email" },
  ],
};
function Fixture() {
  const [b, setB] = useState(initial);
  return <main className="scout-app" style={{ padding: 16, maxWidth: 760 }}><RulesBucketEditor state={fixtureState()} bucket={b} onChange={setB} onApprove={() => {}} onDismiss={() => {}} /></main>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
