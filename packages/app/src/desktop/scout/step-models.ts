import type { StepModel } from "./types";

export const MAX_STEP_MODELS = 3;

/** Clean a `use_skill` step's model list from untrusted JSON: drop malformed entries, keep the first 3 (order = priority), undefined when nothing valid is left. */
export function normalizeStepModels(raw: unknown): StepModel[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: StepModel[] = [];
  for (const m of raw) {
    if (typeof m !== "object" || m === null || Array.isArray(m)) continue;
    const o = m as Record<string, unknown>;
    if (typeof o.agent !== "string" || !o.agent || typeof o.model !== "string") continue;
    const effort = typeof o.effort === "string" && o.effort ? o.effort : "default";
    out.push({ agent: o.agent, model: o.model, effort, ...(typeof o.speed === "string" && o.speed ? { speed: o.speed } : {}) });
    if (out.length === MAX_STEP_MODELS) break;
  }
  return out.length ? out : undefined;
}
