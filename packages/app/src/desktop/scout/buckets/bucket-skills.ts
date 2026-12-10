/**
 * Bucket-private skills: `<app data>/scout-skills/<bucketId>/<skillName>/SKILL.md` plus any files and folders.
 * Host commands live in apps/native/src-tauri/src/scout_skills.rs. Not projected to harnesses; only that bucket's runs use them.
 * All `path` values are relative to the bucket's folder and start with the skill name ("tone/SKILL.md", "tone/refs/price.pdf").
 * Nothing falls back: a host error rejects with the host's message.
 */
import { scoutInvoke } from "../scout-invoke";

export interface SkillEntry { path: string; name: string; kind: "file" | "dir"; size: number; /** ms epoch */ mtime: number }
export interface SkillTree { /** Absolute folder on the Mac. */ dir: string; exists: boolean; entries: SkillEntry[] }
export type UploadSource = { dataBase64: string; sourcePath?: undefined } | { sourcePath: string; dataBase64?: undefined };

const parse = <T,>(res: unknown): T => (typeof res === "string" ? JSON.parse(res) : res) as T;
const call = async <T,>(cmd: string, args: Record<string, unknown>): Promise<T> => parse<T>(await scoutInvoke<unknown>(cmd, args));
const invokeHost = scoutInvoke;
export const skillMdPath = (skill: string): string => `${skill}/SKILL.md`;

export const bucketSkills = {
  list: (bucketId: string, skill: string) => invokeHost<unknown>("scout_skill_list", { bucketId, skill }).then(parse<SkillTree>),
  readText: async (bucketId: string, path: string): Promise<string> => { const r = await invokeHost<unknown>("scout_skill_read_text", { bucketId, path }); return typeof r === "string" ? r : String(r); },
  writeText: (bucketId: string, path: string, content: string) => call<{ path: string; bytes: number }>("scout_skill_write_text", { bucketId, path, content }),
  /** Creates a new file; rejects when it exists. */
  upload: async (bucketId: string, path: string, src: UploadSource) => { return call<{ path: string; bytes: number }>("scout_skill_upload", { bucketId, path, dataBase64: src.dataBase64 ?? null, sourcePath: src.sourcePath ?? null }); },
  /** Overwrites an existing file; rejects when it does not exist. */
  replace: async (bucketId: string, path: string, src: UploadSource) => { return call<{ path: string; bytes: number }>("scout_skill_replace", { bucketId, path, dataBase64: src.dataBase64 ?? null, sourcePath: src.sourcePath ?? null }); },
  /** File or folder. */
  delete: (bucketId: string, path: string) => call<{ path: string }>("scout_skill_delete", { bucketId, path }),
  mkdir: (bucketId: string, path: string) => call<{ path: string }>("scout_skill_mkdir", { bucketId, path }),
  /** Copies the shared skill (Freddai skills store) into this bucket under the same name. */
  createFromShared: (bucketId: string, sharedSkillName: string) => call<{ skill: string }>("scout_skill_create_from_shared", { bucketId, sharedSkillName }),
  /** For the PDF preview. */
  readBytes: async (bucketId: string, path: string): Promise<Uint8Array> => {
    const r = await call<{ dataBase64: string }>("scout_skill_read_bytes", { bucketId, path });
    const bin = atob(r.dataBase64);
    return Uint8Array.from(bin, c => c.charCodeAt(0));
  },
};

/** What the triage agent receives for one `use_skill` step. */
export interface BucketSkillContext { skill: string; dir: string; instructions: string; files: string[] }
/** Keyed by bucket id, then skill name. */
export type BucketSkillContexts = Record<string, Record<string, BucketSkillContext>>;

export interface BucketSkillFailure { bucketId: string; message: string }
export interface BucketSkillLoad { contexts: BucketSkillContexts; failures: BucketSkillFailure[] }

/**
 * Checks (SKILL.md present) and reads the skill of every enabled `use_skill` step of the given buckets.
 * A bucket whose skill cannot be loaded is reported in `failures` (and `console.error`ed as `scout-skills.load_failed`); the other buckets still load.
 * A failed bucket has no entry in `contexts`.
 */
export async function loadBucketSkillContexts(buckets: { id: string; name?: string; steps: { kind: string; skillName?: string; enabled?: boolean }[] }[], api: Pick<typeof bucketSkills, "list" | "readText"> = bucketSkills): Promise<BucketSkillLoad> {
  const contexts: BucketSkillContexts = {};
  const failures: BucketSkillFailure[] = [];
  for (const b of buckets) {
    const mine: Record<string, BucketSkillContext> = {};
    try {
      for (const st of b.steps) {
        if (st.kind !== "use_skill" || st.enabled === false) continue;
        if (!st.skillName) throw new Error(`a use_skill step has no skillName`);
        if (mine[st.skillName]) continue;
        const tree = await api.list(b.id, st.skillName);
        if (!tree.exists || !tree.entries.some(e => e.path === skillMdPath(st.skillName!))) throw new Error(`skill "${st.skillName}" has no SKILL.md in ${tree.dir}`);
        const instructions = await api.readText(b.id, skillMdPath(st.skillName));
        mine[st.skillName] = { skill: st.skillName, dir: tree.dir, instructions, files: tree.entries.filter(e => e.kind === "file" && e.path !== skillMdPath(st.skillName!)).map(e => `${tree.dir}/${e.path.slice(st.skillName!.length + 1)}`) };
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("scout-skills.load_failed", { bucketId: b.id, message });
      failures.push({ bucketId: b.id, message });
      continue;
    }
    if (Object.keys(mine).length) contexts[b.id] = mine;
  }
  return { contexts, failures };
}
