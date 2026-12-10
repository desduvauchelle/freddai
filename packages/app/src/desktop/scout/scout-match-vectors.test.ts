// Shared with crates/core/src/scout_match.rs: the Rust matcher (host-side sync) and model.ts must agree on every vector.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { matchBucket, ownerFor } from "./model";
import type { Bucket, Item, Source } from "./types";

interface Vectors {
  sources: Source[];
  match: { name: string; bucket: Bucket; item: Item; expect: boolean }[];
  owner: { name: string; buckets: Bucket[]; item: Item; expect: string | null }[];
}
const vectors: Vectors = JSON.parse(readFileSync(resolve(__dirname, "../../../../../crates/core/tests/fixtures/scout_match_vectors.json"), "utf8"));
// JSON has `null` where the TS types have `undefined`.
const clean = <T,>(v: T): T => JSON.parse(JSON.stringify(v, (_k, x) => (x === null ? undefined : x)), (_k, x) => x) as T;

describe("scout match vectors (shared with the Rust matcher)", () => {
  it("has vectors", () => { expect(vectors.match.length).toBeGreaterThan(40); expect(vectors.owner.length).toBeGreaterThan(5); });
  for (const c of vectors.match) {
    it(`match: ${c.name}`, () => {
      const bucket = { ...c.bucket, workspaceId: c.bucket.workspaceId ?? null } as Bucket;
      expect(matchBucket(bucket, clean(c.item), { items: { sources: vectors.sources } }).matches).toBe(c.expect);
    });
  }
  for (const c of vectors.owner) {
    it(`owner: ${c.name}`, () => {
      const buckets = c.buckets.map(b => ({ ...b, workspaceId: b.workspaceId ?? null }) as Bucket);
      expect(ownerFor(clean(c.item), buckets, vectors.sources)?.id ?? null).toBe(c.expect);
    });
  }
});
