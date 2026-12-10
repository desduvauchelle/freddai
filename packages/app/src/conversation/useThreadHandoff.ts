import { useCallback, useEffect, useRef, useState } from "react";
import type { HandoffSummary } from "@freddai/shared/agent/types";
import { invoke } from "@freddai/shared/agent/transport";
import { selectThreadHandoff, type HandoffOutcome, type ResolveHandoff } from "./handoff";

/** Desktop route: the Tauri command `vault_handoff_resolve`. Companions pass `client.handoffResolve` instead. */
export const resolveHandoffOnDesktop: ResolveHandoff = ({ id, outcome, note }) =>
  invoke<unknown>("vault_handoff_resolve", { id, outcome, note: note ?? null }).then(() => undefined);

/**
 * The waiting handoff for `threadId` from the snapshot, plus `resolve`.
 * `resolve` tracks `resolving` / `error` and, once the host accepted it, `resolved` (true until the snapshot drops the handoff).
 * A failure is rethrown after being stored so callers cannot silently ignore it.
 */
export function useThreadHandoff(threadId: string | null | undefined, source: { handoffs?: readonly HandoffSummary[] | null; resolve?: ResolveHandoff }) {
  const handoff = selectThreadHandoff(source.handoffs, threadId);
  const [resolving, setResolving] = useState(false);
  const [resolved, setResolved] = useState<{ id: string; outcome: HandoffOutcome } | null>(null);
  const [error, setError] = useState("");
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const resolver = source.resolve ?? resolveHandoffOnDesktop;
  const id = handoff?.id;
  const resolve = useCallback(async (outcome: HandoffOutcome, note?: string) => {
    if (!id) return;
    setResolving(true); setError("");
    try {
      await resolver({ id, outcome, note: note?.trim() || undefined });
      if (live.current) setResolved({ id, outcome });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("[handoff] resolve failed", { id, outcome, message });
      if (live.current) setError(message || "Could not reach your Mac.");
    } finally { if (live.current) setResolving(false); }
  }, [id, resolver]);
  return { handoff, resolve, resolving, error, resolved: handoff && resolved?.id === handoff.id ? resolved.outcome : null };
}
