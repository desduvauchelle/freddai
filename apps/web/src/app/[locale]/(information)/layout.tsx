import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { getDictionary } from "@/i18n";
import "../inner.css";

export default async function InformationLayout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const dict = await getDictionary(locale);
  return <div className="inner">
    <a className="skip-link btn btn-primary" href="#content">{dict.skip}</a>
    <SiteHeader locale={locale} dict={dict} />
    <main id="content" className="in-wrap in-read"><article className="in-prose">{children}</article></main>
    <SiteFooter locale={locale} dict={dict} />
  </div>;
}
