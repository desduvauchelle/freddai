import { getBlogTopic } from "@growth-engine/sdk-server";
import { cache } from "react";
import { notFound } from "next/navigation";
import { getDb } from "@/lib/db";
import { localizedPath } from "@/lib/i18n-utils";
import { PostRow } from "@/components/PostRow";
import { configured } from "@/lib/content";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ locale: string; slug: string }> };
const lookup = cache(async (slug: string, locale: string) => {
  if (!configured()) notFound();
  const hub = await getBlogTopic(getDb(), slug, locale);
  if (!hub) notFound();
  return hub;
});
export async function generateMetadata({ params }: Props) {
  const { slug, locale } = await params;
  const { topic } = await lookup(slug, locale);
  return {
    title: topic.label + " | Freddai field notes",
    description: "Read Freddai project notes about " + topic.label + ".",
    alternates: { canonical: localizedPath("/blog/topic/" + slug, locale) },
  };
}
export default async function Hub({ params }: Props) {
  const { slug, locale } = await params;
  const { topic, posts } = await lookup(slug, locale);
  return (
    <main className="in-wrap blog-index" id="content">
      <a className="text-link" href={localizedPath("/blog", locale)}>← Field notes</a>
      <h1>{topic.label}</h1>
      <div className="post-list">
        {posts.map((post) => (
          <PostRow key={post.id} post={post} locale={locale} />
        ))}
      </div>
    </main>
  );
}
