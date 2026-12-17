import {
  getBlogTopics,
  getBlogPosts,
  getBlogPost,
} from "@growth-engine/sdk-server";
import { cache } from "react";
import { getDb } from "./db";
import { localizedPath } from "./i18n-utils";

export const origin = "https://freddai.ai-juicing.com";
export const articlePath = (
  post: { urlPath?: string | null; slug: string },
  locale: string,
) =>
  localizedPath(
    "/blog/" + (post.urlPath || post.slug).split("/").map(encodeURIComponent).join("/"),
    locale,
  );

export async function getPosts(locale: string) {
  if (!configured()) return [];
  const db = getDb();
  const posts = [];
  for (;;) {
    const batch = await getBlogPosts(db, {
      locale,
      limit: 100,
      offset: posts.length,
    });
    posts.push(...batch);
    if (batch.length < 100) return posts;
  }
}
export const getArticle = cache(async (slug: string, locale: string) => {
  if (!configured()) return null;
  return getBlogPost(getDb(), slug, locale);
});

export const configured = () =>
  Boolean(process.env.TURSO_DATABASE_URL || process.env.TURSO_AUTH_TOKEN);
export const topicsFor = async (locale: string) =>
  configured() ? getBlogTopics(getDb(), locale) : [];
