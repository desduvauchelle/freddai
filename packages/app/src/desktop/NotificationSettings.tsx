import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Loader2 } from "lucide-react";
import { Field, FieldContent, FieldLabel, FieldDescription } from "@freddai/ui/components/field";
import { Switch } from "@freddai/ui/components/switch";
import { Button } from "@freddai/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@freddai/ui/components/select";
import {
  DURATION_OPTIONS, NOTIFICATION_KINDS, PHONE_PUSH_KEYS, PHONE_PUSH_KINDS, PRESENTATION_OPTIONS, SCOUT_NOTIFICATION_KINDS, getLastPushFailure, loadNotificationSettings, saveNotificationSettings, sendTestNotification, subscribeLastPushFailure,
  type NotificationDuration, type NotificationPresentation, type NotifyResult, type NotificationSettings as Settings,
} from "./notifications/notifications";

type TestState = { state: "idle" } | { state: "sending" } | { state: "done"; result: NotifyResult } | { state: "error"; message: string };
function testMessage(t: TestState): string {
  if (t.state === "error") return t.message;
  if (t.state !== "done") return "Shows a notification the way you chose above.";
  const { via, error } = t.result;
  if (via === "native") return "Sent as a macOS notification — check Notification Center if you don't see it.";
  if (via === "suppressed") return "Not shown: you are already looking at this.";
  return error ? `macOS notification failed: ${error}. Shown as an in-app toast instead.` : "Shown as an in-app toast at the bottom right.";
}

export function NotificationSettings() {
  const [settings, setSettings] = useState<Settings>(), [error, setError] = useState("");
  const [test, setTest] = useState<TestState>({ state: "idle" });
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const pushFailure = useSyncExternalStore(subscribeLastPushFailure, getLastPushFailure);
  useEffect(() => {
    let active = true;
    loadNotificationSettings().then(s => { if (active) setSettings(s); }).catch(e => { if (active) setError(`Cannot load notification settings: ${String(e)}`); });
    return () => { active = false; };
  }, []);
  async function update(patch: Partial<Settings>) {
    if (!settings) return;
    const previous = settings;
    setSettings({ ...settings, ...patch });
    try { setSettings(await saveNotificationSettings({ ...settings, ...patch })); setError(""); }
    catch (e) { setSettings(previous); setError(`Cannot save notification settings: ${String(e)}`); }
  }
  function sendTest() {
    setTest({ state: "sending" });
    sendTestNotification().then(result => { if (mounted.current) setTest({ state: "done", result }); }, e => { if (mounted.current) setTest({ state: "error", message: e instanceof Error ? e.message : String(e) }); });
  }
  const isScoutKind = (kind: string) => (SCOUT_NOTIFICATION_KINDS as readonly string[]).includes(kind);
  const mainKinds = NOTIFICATION_KINDS.filter(k => !isScoutKind(k.kind));
  const scoutKinds = NOTIFICATION_KINDS.filter(k => isScoutKind(k.kind));
  const phoneKinds = NOTIFICATION_KINDS.filter(k => (PHONE_PUSH_KINDS as readonly string[]).includes(k.kind));
  return <section aria-labelledby="notification-settings-heading">
    <h2 id="notification-settings-heading">On this Mac</h2>
    <h3>Notify me about</h3>
    {mainKinds.map(({ kind, label, description }) => <Field key={kind} orientation="horizontal">
      <FieldContent><FieldLabel htmlFor={`notify-${kind}`}>{label}</FieldLabel><FieldDescription>{description}</FieldDescription></FieldContent>
      <Switch id={`notify-${kind}`} aria-label={label} checked={settings?.[kind] ?? false} disabled={!settings} onCheckedChange={v => void update({ [kind]: v })} />
    </Field>)}
    <h3 id="notification-scout-heading">Scout</h3>
    <div role="group" aria-labelledby="notification-scout-heading" className="flex flex-col gap-6">
      {scoutKinds.map(({ kind, label, description }) => <Field key={kind} orientation="horizontal">
        <FieldContent><FieldLabel htmlFor={`notify-${kind}`}>{label}</FieldLabel><FieldDescription>{description}</FieldDescription></FieldContent>
        <Switch id={`notify-${kind}`} aria-label={label} checked={settings?.[kind] ?? false} disabled={!settings} onCheckedChange={v => void update({ [kind]: v })} />
      </Field>)}
    </div>
    <h3>Behaviour</h3>
    <Field orientation="horizontal">
      <FieldContent><FieldLabel htmlFor="notify-duration">How long notifications stay</FieldLabel><FieldDescription>In-app notifications slide in at the bottom right and go away on their own. Hover to keep one open.</FieldDescription></FieldContent>
      <Select value={settings?.duration ?? ""} disabled={!settings} onValueChange={v => void update({ duration: v as NotificationDuration })}>
        <SelectTrigger id="notify-duration" aria-label="How long notifications stay"><SelectValue placeholder="Duration" /></SelectTrigger>
        <SelectContent>{DURATION_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
      </Select>
    </Field>
    <Field orientation="horizontal">
      <FieldContent><FieldLabel htmlFor="notify-presentation">Show notifications as</FieldLabel><FieldDescription>{PRESENTATION_OPTIONS.find(o => o.value === settings?.presentation)?.description ?? PRESENTATION_OPTIONS[0].description}</FieldDescription></FieldContent>
      <Select value={settings?.presentation ?? ""} disabled={!settings} onValueChange={v => void update({ presentation: v as NotificationPresentation })}>
        <SelectTrigger id="notify-presentation" aria-label="Show notifications as"><SelectValue placeholder="Presentation" /></SelectTrigger>
        <SelectContent>{PRESENTATION_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
      </Select>
    </Field>
    <Button variant="outline" disabled={test.state === "sending"} aria-busy={test.state === "sending"} onClick={sendTest}>{test.state === "sending" ? <><Loader2 aria-hidden="true" className="size-3.5 animate-spin" />Sending…</> : "Send a test notification"}</Button>
    <p className="capture-help" role="status" aria-label="Test notification result" aria-live="polite" data-state={test.state}>{testMessage(test)}</p>
    <h2 id="notification-phone-heading">On my phone</h2>
    <Field orientation="horizontal">
      <FieldContent><FieldLabel htmlFor="notify-phone-push">Also notify my iPhone</FieldLabel><FieldDescription>Sends a push to paired phones when a task finishes, fails or needs approval. The relay only sees which kind.</FieldDescription></FieldContent>
      <Switch id="notify-phone-push" checked={settings?.phonePush ?? false} disabled={!settings} onCheckedChange={v => void update({ phonePush: v })} />
    </Field>
    {settings?.phonePush && phoneKinds.map(({ kind, label, description }) => {
      const key = PHONE_PUSH_KEYS[kind as typeof PHONE_PUSH_KINDS[number]];
      return <Field key={key} orientation="horizontal">
        <FieldContent><FieldLabel htmlFor={`notify-phone-${kind}`}>{label}</FieldLabel><FieldDescription>{description}</FieldDescription></FieldContent>
        <Switch id={`notify-phone-${kind}`} aria-label={`${label} (phone)`} checked={settings[key]} onCheckedChange={v => void update({ [key]: v })} />
      </Field>;
    })}
    {pushFailure && <p className="capture-help" role="status">Last push failed {new Date(pushFailure.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}: {pushFailure.error}.{pushFailure.disabled ? " Push is paused until you change this setting." : ""}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
