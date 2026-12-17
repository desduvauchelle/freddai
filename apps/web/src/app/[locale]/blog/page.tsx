import { articlePath, getPosts } from "@/lib/content";
import { localizedPath } from "@/lib/i18n-utils";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Field notes | Freddai",
  description:
    "Practical notes on using Claude Code, Codex and Freddai on real projects.",
  alternates: { canonical: "/blog" },
};

export default async function Blog({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const posts = await getPosts(locale);
  return (
    <main className="shell docs-hub" id="content">
      <p className="eyebrow">Freddai blog</p>
      <h1>Field notes</h1>
      {!posts.length && (
        <p className="docs-intro">
          The first article is in the works. In the meantime,{" "}
          <a
            className="underline"
            href={localizedPath("/docs/use-cases", locale)}
          >
            explore the project examples
          </a>
          .
        </p>
      )}
      {posts.map((post) => (
        <article key={post.id} className="my-12 max-w-2xl">
          <h2 className="text-3xl font-semibold">
            <a href={articlePath(post, locale)}>{post.title} →</a>
          </h2>
          <p className="mt-4">{post.seoDesc}</p>
        </article>
      ))}
    </main>
  );
}
