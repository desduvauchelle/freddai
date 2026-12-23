import { BRAND_GLYPHS } from "./brand-glyphs";
import { brandSlugForDomain } from "./brand-domains";
import { feedHue, feedInitials } from "../feed/feed-model";

/** Perceived brightness 0..1 of a hex colour; near-black brands (GitHub, Apple, Uber) would vanish in dark mode, so they follow the text colour instead. */
const luma = (hex: string) => { const n = parseInt(hex, 16); return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255; };

export interface BrandIconProps {
  /** Sender address or domain, e.g. "no-reply@mail.github.com". */
  domain: string;
  /** Used for the initials fallback when the sender is not a known brand. */
  name?: string;
  size?: number;
  className?: string;
}

/** A bundled brand logo (works offline) for known sender domains, an initials avatar otherwise. */
export function BrandIcon({ domain, name = "", size = 36, className }: BrandIconProps) {
  const slug = brandSlugForDomain(domain);
  const glyph = slug ? BRAND_GLYPHS[slug] : undefined;
  const box = { width: size, height: size };
  if (!glyph) {
    return (
      <span className={`brand-icon brand-icon-initials ${className ?? ""}`} data-brand="" aria-hidden="true" style={{ ...box, fontSize: Math.round(size * 0.36), background: `hsl(${feedHue(domain)} 45% 40%)` }}>
        {feedInitials(name, domain.includes("@") ? domain : `x@${domain}`)}
      </span>
    );
  }
  const dark = luma(glyph.hex) < 0.25;
  return (
    <span className={`brand-icon ${className ?? ""}`} data-brand={slug} role="img" aria-label={glyph.title} style={box}>
      <svg viewBox="0 0 24 24" width={Math.round(size * 0.58)} height={Math.round(size * 0.58)} aria-hidden="true" fill={dark ? "currentColor" : `#${glyph.hex}`}><path d={glyph.path} /></svg>
    </span>
  );
}
