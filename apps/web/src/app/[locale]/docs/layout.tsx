import { getDictionary } from "@/i18n";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import "../inner.css";

export default async function DocsLayout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const dict = await getDictionary(locale);
  return <div className="inner">
    <a className="skip-link btn btn-primary" href="#content">{dict.skip}</a>
    <SiteHeader locale={locale} dict={dict} active="docs" />
    {children}
    <SiteFooter locale={locale} dict={dict} />
  </div>;
}
