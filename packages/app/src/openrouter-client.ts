/** Client for the host's OpenRouter commands (hosted model for Scout). The key is write-only: the host never returns it. */
import { invoke } from "@freddai/shared/agent/transport";

export interface OpenRouterStatus { configured: boolean; verified: boolean | null; error: string | null }
export interface OpenRouterModelCheck { ok: boolean; /** Absent for `kind: "decisions"`. */ supportsTools?: boolean; error: string | null }

export interface OpenRouterDecisionModel { id: string; name: string }

export interface OpenRouterApi {
  status(): Promise<OpenRouterStatus>;
  /** null clears the key. */
  setKey(key: string | null): Promise<OpenRouterStatus>;
  /** `kind: "decisions"` checks a decision (classifier) model instead of a tool-calling one. */
  checkModel(model: string, kind?: "decisions"): Promise<OpenRouterModelCheck>;
  /** Decision (classifier) models OpenRouter offers, sorted by display name. Rejects with the host's message on failure; never an empty fallback. */
  decisionModels(): Promise<OpenRouterDecisionModel[]>;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));
/** Host errors come back as strings; keep the text, never swallow it. */
async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try { return await invoke<T>(cmd, args); } catch (e) { throw new Error(msg(e)); }
}

export const tauriOpenRouterApi: OpenRouterApi = {
  status: () => call("openrouter_status"),
  setKey: key => call("openrouter_set_key", { key }),
  checkModel: (model, kind) => call("openrouter_check_model", kind ? { model, kind } : { model }),
  decisionModels: () => call("openrouter_decision_models"),
};

export interface FakeOpenRouterOptions {
  configured?: boolean; verified?: boolean | null; error?: string | null;
  /** Models the fake knows. Default: none. `tools` defaults to true. */
  models?: { slug: string; tools?: boolean }[];
  /** What setKey reports for a non-empty key. Default: verified. */
  keyResult?: { verified: boolean; error?: string | null };
  /** What decisionModels returns. Default: Jev 1.14. */
  decisionModels?: OpenRouterDecisionModel[];
}
export interface FakeOpenRouterApi extends OpenRouterApi {
  /** Test controls. */
  failNext(cmd: keyof OpenRouterApi, message: string): void;
  readonly calls: string[];
}

/** In-memory host for tests and fixtures. */
export function createFakeOpenRouterApi(opts: FakeOpenRouterOptions = {}): FakeOpenRouterApi {
  let configured = opts.configured ?? false;
  let verified: boolean | null = opts.verified === undefined ? (configured ? true : null) : opts.verified;
  let error = opts.error ?? null;
  const failures = new Map<string, string>();
  const calls: string[] = [];
  const snap = (): OpenRouterStatus => ({ configured, verified, error });
  const guard = (cmd: string) => { calls.push(cmd); const f = failures.get(cmd); if (f) { failures.delete(cmd); throw new Error(f); } };
  return {
    calls,
    async status() { guard("status"); return snap(); },
    async setKey(key) {
      guard("setKey");
      configured = !!key;
      if (!key) { verified = null; error = null; }
      else { const r = opts.keyResult ?? { verified: true }; verified = r.verified; error = r.error ?? null; }
      return snap();
    },
    async checkModel(model, kind) {
      guard("checkModel");
      calls.push(kind ? `checkModel:${kind}` : "checkModel:tools");
      const m = (opts.models ?? []).find(x => x.slug === model);
      if (kind === "decisions") return m ? { ok: true, error: null } : { ok: false, error: `Model "${model}" was not found on OpenRouter.` };
      return m ? { ok: true, supportsTools: m.tools ?? true, error: null } : { ok: false, supportsTools: false, error: `Model "${model}" was not found on OpenRouter.` };
    },
    async decisionModels() {
      guard("decisionModels");
      return opts.decisionModels ?? [{ id: "typesafe/jev-1.14", name: "Jev 1.14" }];
    },
    failNext(cmd, m) { failures.set(cmd, m); },
  };
}
