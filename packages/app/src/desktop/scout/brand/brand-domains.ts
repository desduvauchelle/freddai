/** Pure domain -> brand lookup for `BrandIcon`. No React. A sender's domain or any of its subdomains maps to a glyph slug in `brand-glyphs.ts`. */
import { BRAND_GLYPHS } from "./brand-glyphs";

const DOMAINS: Record<string, string[]> = {
  google: ["google.com", "gmail.com", "googlemail.com", "accounts.google.com", "withgoogle.com"],
  github: ["github.com", "githubusercontent.com", "github.io"],
  slack: ["slack.com", "slack-mail.com"],
  amazon: ["amazon.com", "amazon.ca", "amazon.co.uk", "amazon.de", "amazon.fr", "amazon.it", "amazon.es", "amazon.co.jp", "amazon.com.au", "amazon.in", "amazonses.com", "amazonpay.com"],
  vercel: ["vercel.com", "vercel.app"],
  mongodb: ["mongodb.com", "mongodb.net"],
  robinhood: ["robinhood.com"],
  apple: ["apple.com", "icloud.com", "me.com"],
  microsoft: ["microsoft.com", "outlook.com", "live.com", "office.com", "office365.com", "microsoftonline.com", "hotmail.com", "azure.com"],
  stripe: ["stripe.com"],
  linkedin: ["linkedin.com"],
  meta: ["meta.com", "fb.com"],
  facebook: ["facebook.com", "facebookmail.com"],
  uber: ["uber.com"],
  lyft: ["lyft.com"],
  notion: ["notion.so", "notion.com"],
  figma: ["figma.com"],
  linear: ["linear.app"],
  squarespace: ["squarespace.com"],
  bankofamerica: ["bankofamerica.com", "bofa.com"],
  openai: ["openai.com"],
  anthropic: ["anthropic.com", "claude.ai"],
  x: ["x.com", "twitter.com"],
  paypal: ["paypal.com"],
  dropbox: ["dropbox.com"],
  zoom: ["zoom.us", "zoom.com"],
  atlassian: ["atlassian.com", "atlassian.net"],
  discord: ["discord.com"],
  shopify: ["shopify.com"],
  ups: ["ups.com"],
  fedex: ["fedex.com"],
  usps: ["usps.com"],
  netflix: ["netflix.com"],
  spotify: ["spotify.com"],
  cloudflare: ["cloudflare.com"],
  supabase: ["supabase.com", "supabase.io"],
  sentry: ["sentry.io"],
  docker: ["docker.com"],
  npm: ["npmjs.com"],
};

const BY_DOMAIN = new Map<string, string>(Object.entries(DOMAINS).flatMap(([slug, ds]) => ds.map(d => [d, slug] as const)));

/** The bare lower-case host of an email address or a domain / URL-ish string. */
export function hostOf(input: string): string {
  const s = input.trim().toLowerCase();
  const at = s.includes("@") ? s.slice(s.lastIndexOf("@") + 1) : s;
  return at.replace(/^https?:\/\//, "").split(/[/?#:]/)[0]!.replace(/>$/, "");
}

/** Slug of the brand that owns this sender domain (subdomains included), or undefined for an unknown sender. */
export function brandSlugForDomain(input: string): string | undefined {
  const parts = hostOf(input).split(".").filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    const slug = BY_DOMAIN.get(parts.slice(i).join("."));
    if (slug && BRAND_GLYPHS[slug]) return slug;
  }
  return undefined;
}
