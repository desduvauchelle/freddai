import { createContext, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Switch } from "@freddai/ui/components/switch";
import { Button } from "@freddai/ui/components/button";

type Item = { path: string; kind: string; bytes: number; shown: number | null; managed: boolean; due: boolean };
type Result = { enabled: boolean; items: Item[] };
export type ReviewRequest = (input: { event?: boolean; enabled?: boolean; shown?: string[]; keep?: string }) => Promise<Result>;
export const macReview: ReviewRequest = input => invoke("recording_review", { input });
export const ReviewContext = createContext<ReviewRequest | undefined>(undefined);
const summary = (rows: Item[]) => {
  const bytes = rows.reduce((sum, row) => sum + row.bytes, 0);
  return rows.length + (rows.length === 1 ? " file · " : " files · ") + bytes.toLocaleString() + " bytes";
};
export function RecordingReview({ request = macReview }: { request?: ReviewRequest }) {
  const [data, setData] = useState<Result>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function refresh(input: Parameters<ReviewRequest>[0]) {
    setBusy(true);
    try { setData(await request(input)); setError(""); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    void refresh({});
    const id = setInterval(() => { if (!document.hidden) void refresh({}); }, 60000);
    return () => clearInterval(id);
  }, [request]);
  const rows = data?.items ?? [];
  const ready = rows.filter(r => r.managed && r.shown != null && r.due);
  const groups: [string, Item[]][] = [
    ["Ready for Trash approval", ready],
    ["Under seven days", rows.filter(r => r.shown != null && !r.due)],
    ["First shown unknown", rows.filter(r => r.shown == null && r.managed)],
    ["Unverified MP4s · separate review", rows.filter(r => !r.managed && r.kind === "Screen")],
    ["Unverified audio · excluded", rows.filter(r => !r.managed && r.kind !== "Screen")],
  ];
  return <section className="space-y-3" aria-label="Recording retention">
    <div style={{display:"flex", justifyContent:"space-between", alignItems:"center", gap:12}}>
      <strong>Review recordings after 7 days</strong>
      <Switch aria-label="Review recordings after 7 days" checked={!!data?.enabled} disabled={!data || busy} onCheckedChange={enabled => void refresh({enabled})}/>
    </div>
    <p className="capture-help">Review diagnostic MP4s and unsaved call audio on this Mac seven days after first shown in a conversation. Unknown dates, active calls and saved audio stay out. Chats and transcripts stay intact. Moving files to Trash requires fresh approval.</p>
    {error && <p role="alert">{error}</p>}
    {data?.enabled && <>
      {["Screen", "Voice", "Generated reply"].map(kind => <div key={kind}>{kind} · {summary(rows.filter(r => r.kind === kind))}</div>)}
      {groups.map(([title, list]) => <details key={title}>
        <summary style={{cursor:"pointer"}}>{title} · {summary(list)}</summary>
        <div style={{maxHeight:250,overflow:"auto"}}>
          {list.map(r => <div key={r.path} style={{overflowWrap:"anywhere",fontSize:12,padding:"8px 0"}}>
            <div>{r.path}</div>{r.kind} · {r.bytes.toLocaleString()} bytes · {r.shown ? new Date(r.shown).toLocaleString() : "First shown unknown"}
            {(r.managed || r.kind === "Screen") && <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh({keep:r.path})}>Keep</Button>}
          </div>)}
        </div>
      </details>)}
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh({})}>Refresh</Button>
      {rows.some(r => !r.managed && r.kind === "Screen") && <Button size="sm" variant="outline" disabled={busy} onClick={() => {
        const legacy = rows.filter(r => !r.managed && r.kind === "Screen");
        const text = ["Separate proposal for unverified diagnostic MP4s. First shown unknown. Move exactly these files to Trash? " + summary(legacy), ...legacy.map(r => r.path + " · " + r.bytes + " bytes")].join("\n");
        void navigator.clipboard.writeText(text).catch(e => setError(String(e)));
      }}>Copy separate MP4 proposal</Button>}
      {!!ready.length && <Button size="sm" variant="outline" disabled={busy} onClick={() => {
        const text = ["Move exactly these recordings to Trash? " + summary(ready), ...ready.map(r => r.path + " · " + r.bytes + " bytes")].join("\n");
        void navigator.clipboard.writeText(text).catch(e => setError(String(e)));
      }}>Copy Trash approval request</Button>}
    </>}
  </section>;
}
