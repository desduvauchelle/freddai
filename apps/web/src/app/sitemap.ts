import { guides } from "@/lib/docs";
import { topicsFor, getPosts, origin, articlePath } from "@/lib/content";
import { supportedLocales } from "@/i18n/config";
import { localizedPath } from "@/lib/i18n-utils";

export const dynamic = "force-dynamic";
export default async function sitemap() {
  const pages = [
    "/",
    "/blog",
    "/support",
    "/privacy",
    "/docs",
    ...guides.map((g) => "/docs/" + g.slug),
  ];
  return (
    await Promise.all(
      supportedLocales.map(async (locale) => [
        ...pages.map((path) => ({ url: origin + localizedPath(path, locale) })),
        ...(await topicsFor(locale)).map((t) => ({
          url: origin + localizedPath("/blog/topic/" + t.slug, locale),
        })),
        ...(await getPosts(locale)).map((post) => ({
          url: origin + articlePath(post, locale),
          lastModified: post.updatedAt,
        })),
      ]),
    )
  ).flat();
}
