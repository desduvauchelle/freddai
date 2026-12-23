import { AnalyticsChoice } from "./AnalyticsChoice";
import { ThemePicker } from "@/components/ThemePicker";
import type { Dictionary } from "@/i18n/dictionaries/en";
import { guides } from "@/lib/docs";
import { localizedPath } from "@/lib/i18n-utils";

export function SiteFooter({ locale, dict }: { locale: string; dict: Dictionary }) {
  return <footer className="shell docs-footer">
    <div className="footer-top"><a className="brand-link" href={localizedPath("/", locale)}><img src="/brand/icon.svg" width="36" height="36" alt="" />Freddai</a><p>{dict.footer}</p></div>
    <nav aria-label="Documentation" className="footer-guides"><a href={localizedPath("/blog",locale)}>Blog</a><a href={localizedPath("/docs", locale)}>Documentation</a>{guides.map(guide => <a key={guide.slug} href={localizedPath(`/docs/${guide.slug}`, locale)}>{guide.title}</a>)}</nav>
    <div className="footer-bottom"><p>© 2026 Denis Duvauchelle</p><div className="footer-controls"><a href={localizedPath("/support", locale)}>Support</a><a href={localizedPath("/privacy", locale)}>Privacy</a><a href="https://github.com/desduvauchelle/freddai" className="text-link">{dict.source} ↗</a><ThemePicker dict={dict} /></div></div>
  <p className="trademark-note">{dict.trademarks}</p>
  <AnalyticsChoice id={process.env.GA_MEASUREMENT_ID}/>
  </footer>;
}
