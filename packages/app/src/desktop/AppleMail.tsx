import { useEffect, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import { Field, FieldContent, FieldLabel, FieldDescription } from "@freddai/ui/components/field";
import { Switch } from "@freddai/ui/components/switch";
import { tauriAppleMailApi, type AppleMailApi, type AppleMailStatus } from "../apple-mail-client";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function AccessLine({ status }: { status: AppleMailStatus }) {
  const detail = status.detail ?? "";
  switch (status.access) {
    case "granted": {
      const n = status.accounts;
      return <p role="status" className="capture-help">{n === null ? "Connected. Mail accounts available." : `Connected. ${n} mail account${n === 1 ? "" : "s"} available.`}</p>;
    }
    case "denied":
      return <p role="alert">{detail} Allow it in System Settings → Privacy &amp; Security → Automation → Freddai → Mail, then check again.</p>;
    case "unavailable":
      return <p role="alert">{detail}</p>;
    default:
      return <p role="status" className="capture-help">Access has not been checked yet.</p>;
  }
}

export function AppleMailPanel({ native, api = tauriAppleMailApi }: { native: boolean; api?: AppleMailApi }) {
  const [status, setStatus] = useState<AppleMailStatus | null>(null), [error, setError] = useState("");
  const [busy, setBusy] = useState<null | "enable" | "check" | "disable">(null);
  useEffect(() => {
    if (!native) return;
    let active = true;
    api.status().then(v => { if (active) setStatus(v); }).catch(e => { if (active) setError(errText(e)); });
    return () => { active = false; };
  }, [native, api]);
  async function run(kind: "enable" | "check" | "disable", op: () => Promise<AppleMailStatus>) {
    setBusy(kind); setError("");
    try { setStatus(await op()); } catch (e) { setError(errText(e)); } finally { setBusy(null); }
  }
  const supported = status?.supported ?? true;
  return <section aria-labelledby="apple-mail-heading">
    <h3 id="apple-mail-heading">Apple Mail</h3>
    <p className="capture-help">Let agents read email from the Mail app on this Mac. Read-only: agents cannot send, delete or move mail.</p>
    <Field orientation="horizontal">
      <FieldContent><FieldLabel htmlFor="apple-mail-enabled">Allow agents to read Apple Mail</FieldLabel><FieldDescription>macOS will ask you to let Freddai control Mail the first time.</FieldDescription></FieldContent>
      <Switch id="apple-mail-enabled" checked={status?.enabled ?? false} disabled={!native || !!busy || !status || !supported}
        onCheckedChange={v => void run(v ? "enable" : "disable", () => api.setEnabled(v))} />
    </Field>
    {status && !supported && <p className="capture-help">Apple Mail is only available on macOS.</p>}
    {busy === "enable" && <p role="status" className="capture-help">Waiting for macOS permission…</p>}
    {busy === "check" && <p role="status" className="capture-help">Checking access…</p>}
    {status?.enabled && supported && !busy && <AccessLine status={status} />}
    {status?.enabled && supported && <Button type="button" variant="outline" disabled={!native || !!busy} onClick={() => void run("check", () => api.checkAccess())}>Check access</Button>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
