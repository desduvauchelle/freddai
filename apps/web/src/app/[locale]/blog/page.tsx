import { articlePath, getPosts } from "@/lib/content";
import { localizedPath } from "@/lib/i18n-utils";
import { PostRow } from "@/components/PostRow";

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
    <main className="in-wrap blog-index" id="content">
      <p className="eyebrow in-tagline">
        <i aria-hidden="true" /> Freddai blog
      </p>
      <h1>Field notes</h1>
      {!posts.length && (
        <div className="in-window in-empty">
          <div className="in-bar" aria-hidden="true">Field notes</div>
          <div className="in-empty-body">
            <img src="/brand/dormouse.svg" width="120" height="120" alt="" />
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
          </div>
        </div>
      )}
      {posts.length > 0 && (
        <div className="post-list">
          {posts.map((post) => (
            <PostRow key={post.id} post={post} locale={locale} />
          ))}
        </div>
      )}
    </main>
  );
}
