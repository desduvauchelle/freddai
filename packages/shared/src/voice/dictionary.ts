/** Voice transcription dictionary client: persistent "heard -> replacement" rules applied to dictation and call transcripts.
 * Rules live on the Mac side; this module only talks to it through Tauri commands. Errors are rethrown as Error with the host's message. */
import { invoke } from "@tauri-apps/api/core";

export type DictionaryRuleSource = "seed" | "settings" | "agent";
export type DictionaryRule = {
  id: string; heard: string; replacement: string; enabled: boolean; keepAfter: string[];
  source: DictionaryRuleSource; createdAt: number; updatedAt: number;
};
export type DictionaryHit = { ruleId: string; heard: string; replacement: string };
export type DictionaryPreview = { text: string; hits: DictionaryHit[] };
export type DictionaryRuleInput = { heard: string; replacement: string; enabled?: boolean; keepAfter?: string[] };
export type DictionaryRulePatch = Partial<DictionaryRuleInput>;

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try { return await invoke<T>(command, args); }
  catch (e) { throw e instanceof Error ? e : new Error(String(e)); }
}

export const voiceDictionary = {
  list: async (): Promise<DictionaryRule[]> => (await call<{ rules: DictionaryRule[] }>("voice_dictionary_list")).rules,
  add: (input: DictionaryRuleInput) => call<DictionaryRule>("voice_dictionary_add", { input }),
  update: (id: string, patch: DictionaryRulePatch) => call<DictionaryRule>("voice_dictionary_update", { id, patch }),
  remove: (id: string) => call<DictionaryRule>("voice_dictionary_remove", { id }),
  preview: (text: string) => call<DictionaryPreview>("voice_dictionary_preview", { text }),
};

/** "AWS, Amazon" -> ["AWS", "Amazon"] */
export function parseKeepAfter(text: string): string[] { return text.split(",").map(s => s.trim()).filter(Boolean); }
