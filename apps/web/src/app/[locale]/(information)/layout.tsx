import { SiteFooter } from "@/components/SiteFooter";
import { getDictionary } from "@/i18n";
import { localizedPath } from "@/lib/i18n-utils";

export default async function InformationLayout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  return <>
    <header className="shell site-header"><a href={localizedPath("/", locale)} className="brand-link"><img src="/brand/icon.svg" width="44" height="44" alt="" />Freddai</a></header>
    <main className="shell docs-hub"><article className="docs-article mx-auto max-w-3xl space-y-5 leading-relaxed">{children}</article></main>
    <SiteFooter locale={locale} dict={await getDictionary(locale)} />
  </>;
}
