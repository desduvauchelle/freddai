import "./buckets.css";
import type { Bucket } from "../types";

export const bucketTint = (b: Bucket): string => b.color ?? `hsl(${[...b.id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 7)} 55% 50%)`;

export function BucketBadge({ bucket, size = 32 }: { bucket: Bucket; size?: number }) {
  const c = bucketTint(bucket);
  return (
    <span className="bk-badge" aria-hidden="true" style={{ width: size, height: size, color: c, background: `color-mix(in oklab, ${c} 16%, var(--card))`, borderColor: `color-mix(in oklab, ${c} 35%, var(--border))` }}>
      {bucket.code}
    </span>
  );
}
