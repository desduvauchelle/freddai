import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@freddai/ui/components/button";

type Status = { state: string; number?: string; qr?: string; error?: string; numbers?: string[] };
const command = (action: string, numbers?: string[]) => invoke<Status>("whatsapp_control", { params: { action, numbers } });

export function WhatsAppSettings() {
  const [status, setStatus] = useState<Status>();
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try { const result = await command("status"); if (active) setStatus(result); }
      catch (e) { if (active) setError(String(e)); }
      if (active) timer = setTimeout(refresh, 1200);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, []);
  async function act(action: string, numbers?: string[]) {
    try { setStatus(await command(action, numbers)); setError(""); if (action === "allowlist") setDraft(undefined); }
    catch (e) { setError(String(e)); }
  }
  return <section aria-label="WhatsApp" className="space-y-3 rounded-lg border p-4">
    <h3>WhatsApp</h3>
    <p role="status">{status?.state ?? "Checking connection…"}{status?.number && ' as +' + status.number}</p>
    {(error || status?.error) && <p role="alert">{error || status?.error}</p>}
    <p>WhatsApp may restrict accounts using this unofficial protocol. A separate number is recommended.</p>
    {status?.qr && <><img width={288} height={288} alt="WhatsApp linked-device pairing code" src={status.qr}/><p>In WhatsApp, open Linked devices and choose Link a device.</p></>}
    {status && (["Logged out", "Disconnected"].includes(status.state)
      ? <Button onClick={() => void act("connect")}>Connect WhatsApp</Button>
      : <Button onClick={() => void act("disconnect")}>Disconnect</Button>)}
    <label className="block">Additional allowed numbers (one international number per line)
      <textarea className="block w-full rounded border p-2" value={draft ?? status?.numbers?.join("\n") ?? ""} onChange={e => setDraft(e.target.value)}/>
    </label>
    <Button disabled={draft === undefined} onClick={() => void act("allowlist", draft?.split(/\s+/).filter(Boolean))}>Save allowed numbers</Button>
  </section>;
}
