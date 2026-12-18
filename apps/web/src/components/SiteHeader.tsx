import type { Dictionary } from "@/i18n/dictionaries/en";
import { localizedPath } from "@/lib/i18n-utils";

// Landing-style header shared by the inner pages (docs, blog, privacy, support, 404).
// The current section is marked with data-active, never aria-current (the guide
// sidebar owns the single aria-current="page" on a guide page).
export function SiteHeader({ locale, dict, active }: { locale: string; dict: Dictionary; active?: "docs" | "blog" }) {
  const home = localizedPath("/", locale);
  return <header className="in-header">
    <div className="in-wrap in-header-row">
      <a href={home} className="in-brand"><img src="/brand/dormouse.svg" width="48" height="48" alt="" />Freddai</a>
      <nav className="in-nav" aria-label={dict.navigation}>
        <a className="in-nav-demos" href={`${home}#overview`}>Seven demos</a>
        <a href={localizedPath("/docs", locale)} data-active={active === "docs" ? "true" : undefined}>Docs</a>
        <a href={localizedPath("/blog", locale)} data-active={active === "blog" ? "true" : undefined}>Blog</a>
      </nav>
      <a className="in-pill" href={`${home}#download`}>{dict.cta} ↓</a>
    </div>
  </header>;
}
