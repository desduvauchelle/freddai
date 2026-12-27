import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isUsageExhausted, usageErrorSummary, usageSummary, type UsageLine, type UsageWindow } from "./usage";
import type { Account } from "./types";
import { reportUsageResult, useAccountAuthStore } from "./accountAuth";
import { isAuthError } from "./reconnect";

export type Usage = { windows: UsageWindow[]; checked_at: number };
export type UsageEntry = { usage?: Usage; error?: string };

/** Module-level store so the footer and every account picker read one polled copy of usage. */
let values: Record<string, UsageEntry> = {};
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const snapshot = () => values;
const emit = () => listeners.forEach(l => l());
export function setAccountUsage(id: string, update: (prev: UsageEntry | undefined) => UsageEntry) {
  values = { ...values, [id]: update(values[id]) };
  emit();
}
/** One usage read. The host may answer with its last good reading plus `read_error` when the live read failed. */
export async function readAccountUsage(id: string): Promise<UsageEntry> {
  try {
    const { read_error, ...usage } = await invoke<Usage & { read_error?: string | null }>("account_usage", { account: id });
    return read_error ? { usage, error: read_error } : { usage };
  } catch (e) { return { error: String(e) }; }
}
/** Windows worth showing: an old reading says nothing about a window that has reset since. */
export const currentWindows = (windows: UsageWindow[], stale: boolean, now: number) =>
  stale ? windows.filter(w => w.resets_at == null || w.resets_at * 1000 > now) : windows;
/** Changes whenever any account's usage reading lands. */
export function useAccountUsageRevision() { return useSyncExternalStore(subscribe, snapshot); }
/** Test helper: replace the whole store. */
export function resetAccountUsage(next: Record<string, UsageEntry> = {}) { values = next; emit(); }

const pct = (l: UsageLine) => l.remaining === null ? "??" : `${Math.round(l.remaining)}%`;

/** Polls `account_usage` every 120 s and on `freddai:usage-refresh`. Mount once. */
export function useAccountUsagePoller(accounts: Account[], native: boolean) {
  const ids = accounts.map(a => a.id).join("|");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const refresh = () => setRevision(n => n + 1);
    window.addEventListener("freddai:usage-refresh", refresh);
    return () => window.removeEventListener("freddai:usage-refresh", refresh);
  }, []);
  useEffect(() => {
    if (!native) return;
    let disposed = false, timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      await Promise.all(accounts.map(async a => {
        if (a.provider === "ollama" || a.provider === "openrouter") return;
        const read = await readAccountUsage(a.id);
        if (disposed) return;
        reportUsageResult(a.id, read.error);
        setAccountUsage(a.id, prev => read.usage ? read : { ...prev, error: read.error });
      }));
      if (!disposed) timer = setTimeout(refresh, 120000);
    }
    void refresh(); return () => { disposed = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, native, revision]);
}

/** The usage part of an agent picker row, already worded: the web row and the native sheet only lay it out. */
export type UsageColumns = {
  /** 0-100 for the bar; null draws no bar (no reading, unlimited, pay per use). */
  bar: number | null;
  /** "88% left", "Unlimited", or why there is no number ("Sign-in expired · reconnect"). */
  amount: string;
  /** "resets Fri 09:00"; empty when there is nothing to reset. */
  reset: string;
  /** "2h old" when the reading is not current; empty otherwise. */
  age: string;
};
/** The columns as one spoken sentence. */
export const usageColumnsText = (c: UsageColumns) => [c.amount, c.reset, c.age && `reading is ${c.age}`].filter(Boolean).join(", ");

export type AccountUsageView = {
  columns: UsageColumns;
  remaining: number | null; relativeReset: string; stale: boolean;
  rows: { key: string; name: string; label?: string; text: string }[];
  /** Full one-line usage text (rows joined, or the empty/error/retrieving text). */
  text: string; isError: boolean; /** Session or weekly (All models) window is at 0% left. */ exhausted: boolean; detail: string; ariaText: string; error?: string;
};

export function useAccountUsageView(): (account: Account) => AccountUsageView {
  const all = useSyncExternalStore(subscribe, snapshot);
  const authOf = useAccountAuthStore();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  return a => accountUsageView(a, all[a.id], now, authOf(a.id));
}

/** "7m old", "6h old", "2d old": how long ago a reading that is no longer current was taken. */
function ageLabel(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60000));
  return `${minutes < 60 ? `${minutes}m` : minutes < 2880 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`} old`;
}

/** One presentation for desktop and companion account usage. */
export function accountUsageView(a: { id: string; provider: string }, raw: UsageEntry | undefined, now: number, auth: { status: string } = { status: "unknown" }): AccountUsageView {
    if (a.provider === "ollama") {
      return { remaining: 100, relativeReset: "", stale: false, rows: [], columns: { bar: null, amount: "Unlimited", reset: "", age: "" }, text: "Unlimited",
        isError: false, exhausted: false, detail: "Unlimited", ariaText: "Unlimited" };
    }
    if (a.provider === "openrouter") {
      return { remaining: 100, relativeReset: "", stale: false, rows: [], columns: { bar: null, amount: "Pay per use", reset: "", age: "" }, text: "Pay per use",
        isError: false, exhausted: false, detail: "Billed by OpenRouter", ariaText: "Pay per use, billed by OpenRouter" };
    }
    const usage = raw?.usage;
    // The shared auth state wins: an old auth error is dropped once the account is known valid, and expired is shown whenever the store says so.
    const staleAuthError = !!raw?.error && isAuthError(raw.error) && auth.status === "valid";
    const result = staleAuthError ? { ...raw, error: undefined } : raw;
    const stale = !!result?.error || (!!usage && now - usage.checked_at > 300000);
    const windows = currentWindows(usage?.windows || [], stale, now);
    const summary = usageSummary(windows, now);
    // An old reading says so in the visible text: automatic routing does not rely on it, so it must not look current.
    const readingAge = stale && usage ? ageLabel(now - usage.checked_at) : "";
    const age = readingAge && ` · ${readingAge}`;
    const ariaSuffix = stale ? " · last known" : "";
    const lines: { key: string; name: string; line: UsageLine; label?: string }[] = [];
    if (summary.weekly) lines.push({ key: "week", name: "Week", line: summary.weekly });
    if (!lines.length && summary.limiting && summary.limiting.kind !== "session") lines.push({ key: "limit", name: summary.limiting.label, line: summary.limiting, label: summary.limiting.label });
    const errorText = auth.status === "expired" && ["claude", "codex", "antigravity", "copilot"].includes(a.provider) ? "Sign-in expired · reconnect" : usageErrorSummary(result?.error, a.provider);
    const rows = lines.map(r => ({ key: r.key, name: r.name, label: r.label, text: `${pct(r.line)} left · ${r.line.relativeReset}${age}` }));
    const visible = rows.length ? rows.map((r, i) => `${lines[i].label ? `${lines[i].label} · ` : ""}${r.text}`).join("; ") : (usage && !result?.error ? (usage.windows.length ? "Waiting for usage after the reset" : "No usage limits reported") : (result?.error || auth.status === "expired" ? errorText : "Retrieving usage"));
    const ariaText = lines.length ? lines.map(r => `${pct(r.line)} left · ${r.line.relativeReset} (${r.name})${ariaSuffix}`).join("; ") : visible;
    const detail = [...summary.lines.map(l => `${l.label}: ${pct(l)} left · ${l.resetText}`), ...(stale && lines.length ? [`Last known reading, ${ageLabel(now - (usage?.checked_at ?? now))}. Automatic routing does not count on readings over 5 minutes old.`] : []), ...(result?.error ? [result.error] : [])].join("\n");
    const exhausted = isUsageExhausted(windows, now);
    // A used-up session blocks the agent whatever is left of the week, so that is the number (and the reset) to choose by.
    const blocking = exhausted && summary.session?.remaining === 0 && lines[0]?.line.remaining !== 0 ? summary.session : null;
    const shown = blocking ?? lines[0]?.line;
    const columns: UsageColumns = shown && shown.remaining !== null
      ? { bar: shown.remaining, amount: `${Math.round(shown.remaining)}% left${blocking ? " this session" : ""}`, reset: shown.resetText, age: readingAge }
      : { bar: null, amount: visible, reset: "", age: "" };
    return { columns, remaining: lines[0]?.line.remaining ?? null, relativeReset: lines[0]?.line.relativeReset ?? "", stale, rows, text: visible, isError: !!result?.error, exhausted, detail, ariaText, error: result?.error };
}
