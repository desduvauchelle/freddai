import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { RecommendedAgent } from "@freddai/shared/agent/types";
import { useAccountUsageRevision } from "./useAccountUsage";

/**
 * The agent the host recommends for a NEW thread in `project` (usage-based), or null when it has no opinion, is disabled,
 * or the call failed (logged; the composer then behaves exactly as without a recommendation). Re-asked when the project
 * changes, on `freddai:usage-refresh` and when a usage reading lands. The previous value stays until the new one arrives,
 * but a value for another project is never returned.
 */
export function useRecommendedAgent(project: string, enabled: boolean): RecommendedAgent | null {
  const [found, setFound] = useState<{ project: string; value: RecommendedAgent | null } | null>(null);
  const [tick, setTick] = useState(0);
  const usage = useAccountUsageRevision();
  useEffect(() => {
    const refresh = () => setTick(n => n + 1);
    window.addEventListener("freddai:usage-refresh", refresh);
    return () => window.removeEventListener("freddai:usage-refresh", refresh);
  }, []);
  useEffect(() => {
    if (!enabled || !project) return;
    let cancelled = false;
    // Usage readings arrive in bursts (one per account): coalesce them into one question.
    const timer = setTimeout(async () => {
      try {
        const value = await invoke<RecommendedAgent | null>("recommended_agent", { project });
        if (!cancelled) setFound({ project, value: value?.auto ? value : null });
      } catch (e) {
        console.error(JSON.stringify({ event: "desktop.recommended_agent_failed", project, error: String(e) }));
        if (!cancelled) setFound({ project, value: null });
      }
    }, 150);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [project, enabled, tick, usage]);
  return enabled && found?.project === project ? found.value : null;
}
