import { getBlogTopic } from "@growth-engine/sdk-server";
import { cache } from "react";
import { notFound } from "next/navigation";
import { getDb } from "@/lib/db";
import { localizedPath } from "@/lib/i18n-utils";
import { articlePath, configured } from "@/lib/content";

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
    <main className="shell docs-hub" id="content">
      <a href={localizedPath("/blog", locale)}>← Field notes</a>
      <h1>{topic.label}</h1>
      {posts.map((post) => (
        <h2 key={post.id} className="my-8 text-2xl font-semibold">
          <a href={articlePath(post, locale)}>{post.title} →</a>
        </h2>
      ))}
    </main>
  );
}
