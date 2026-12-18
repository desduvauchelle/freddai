import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { defaultLocale } from "@/i18n/config";
import { getDictionary } from "@/i18n";
import { localizedPath } from "@/lib/i18n-utils";

// Styled 404 body. It has no route params, so it always renders in the default language.
export async function NotFoundPage() {
  const locale = defaultLocale;
  const dict = await getDictionary(locale);
  return <div className="inner">
    <a className="skip-link btn btn-primary" href="#content">{dict.skip}</a>
    <SiteHeader locale={locale} dict={dict} />
    <main id="content" className="in-wrap in-404">
      <img src="/brand/dormouse.svg" width="160" height="160" alt="" />
      <div>
        <p className="eyebrow in-tagline"><i aria-hidden="true" /> 404</p>
        <h1>This page wandered off.</h1>
        <p className="docs-intro">The page you were looking for does not exist or has moved. Head back to the start, or pick up with the docs or the blog.</p>
        <div className="in-404-links">
          <a className="in-pill in-pill-blue" href={localizedPath("/", locale)}>Back to home</a>
          <a className="text-link" href={localizedPath("/docs", locale)}>Read the docs →</a>
          <a className="text-link" href={localizedPath("/blog", locale)}>Browse the blog →</a>
        </div>
      </div>
    </main>
    <SiteFooter locale={locale} dict={dict} />
  </div>;
}
