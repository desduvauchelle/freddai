import { notFound, permanentRedirect } from "next/navigation";
import { marked } from "marked";
import sanitizeHtml from "sanitize-html";
import { getArticle, origin, articlePath } from "@/lib/content";
import {
  TopicChips,
  RelatedArticles,
} from "@growth-engine/sdk-client/components";
import {
  getRelatedPosts,
  getBlogTopicsForPost,
} from "@growth-engine/sdk-server";
import { postDate } from "@/components/PostRow";
import { BlogCta } from "@/components/BlogCta";
import { getDictionary } from "@/i18n";
import { getDb } from "@/lib/db";
import { localePrefix, localizedPath } from "@/lib/i18n-utils";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string[]; locale: string }> };

async function load({ params }: Props) {
  const { slug: segments, locale } = await params;
  const slug = segments.join("/");
  const post = await getArticle(slug, locale);
  if (!post || post.status !== "published") notFound();
  const path = articlePath(post, locale);
  if (post.urlPath && post.urlPath !== slug) permanentRedirect(path);
  return { post, locale, url: origin + path };
}

export async function generateMetadata(props: Props) {
  const { post, url } = await load(props);
  const title = post.seoTitle || post.title;
  const description =
    post.seoDesc ||
    sanitizeHtml(post.content, { allowedTags: [] }).slice(0, 160);
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      type: "article",
      title,
      description,
      url,
      images: post.heroImageUrl ? [post.heroImageUrl] : [],
    },
  };
}

export default async function Article(props: Props) {
  const { post, url, locale } = await load(props);
  const db = getDb();
  const [related, topics] = await Promise.all([
    getRelatedPosts(db, post),
    getBlogTopicsForPost(db, post),
  ]);
  const dict = await getDictionary(locale);
  const html = sanitizeHtml(await marked.parse(post.content), {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, "img"],
    allowedSchemes: ["https", "http", "mailto"],
    allowedAttributes: {
      a: ["href", "title"],
      img: ["src", "alt", "width", "height"],
    },
    transformTags: { h1: "h2" },
  });
  const date = postDate(post.publishedAt, locale);
  const ld = {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: post.title,
    url,
    mainEntityOfPage: url,
    datePublished: post.publishedAt,
    dateModified: post.updatedAt,
    image: post.heroImageUrl || undefined,
    description: post.seoDesc,
  };
  return (
    <main id="content" className="in-wrap post-page">
      <article className="post-article">
        <a className="text-link" href={localizedPath("/blog", locale)}>← Field notes</a>
        {date && (
          <p className="post-date">
            <time dateTime={date.iso}>{date.label}</time>
          </p>
        )}
        <h1>{post.title}</h1>
        {post.heroImageUrl?.startsWith("https://") && (
          <img className="post-hero" alt="" src={post.heroImageUrl} />
        )}
        <div className="post-body" dangerouslySetInnerHTML={{ __html: html }} />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(ld).replace(/</g, "\\u003c"),
          }}
        />
        <BlogCta locale={locale} dict={dict} />
        <TopicChips
          topics={topics}
          label="Filed under"
          locale={locale}
          localePrefix={localePrefix(locale)}
          showCounts={false}
        />
      </article>
      <RelatedArticles
        posts={related.map((p) => ({ ...p, slug: p.urlPath || p.slug }))}
        heading="Related articles"
        locale={locale}
        localePrefix={localePrefix(locale)}
      />
    </main>
  );
}
