import { articlePath } from "@/lib/content";

type RowPost = { id: string; slug: string; urlPath?: string | null; title: string; seoDesc?: string | null; publishedAt?: Date | string | number | null };

export function postDate(value: RowPost["publishedAt"], locale: string) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return { iso: date.toISOString(), label: date.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) };
}

export function PostRow({ post, locale }: { post: RowPost; locale: string }) {
  const date = postDate(post.publishedAt, locale);
  return <article className="post-row">
    {date && <time className="post-date" dateTime={date.iso}>{date.label}</time>}
    <h2><a href={articlePath(post, locale)}>{post.title} →</a></h2>
    {post.seoDesc && <p>{post.seoDesc}</p>}
  </article>;
}
