import { story as copy } from "@/i18n/dictionaries/en";
import { Story, Studio, PingPong, LockIn } from "@/components/Story";
import "./landing.css";
export const metadata = {
  alternates: { canonical: "/" },
  title: "Freddai | Free workspace for Claude Code and Codex",
  description:
    "Freddai is free. Bring Claude Code or Codex into one workspace. Talk without interruptions, record a walkthrough and see what your agents are doing.",
};
import { getDictionary } from "@/i18n";
import { localizedPath } from "@/lib/i18n-utils";
import { latestDownloads } from "@/lib/download";
import { SiteFooter } from "@/components/SiteFooter";
import { BrandMark } from "@/components/BrandMark";

export const revalidate = 300;

export default async function Home({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  const d = await getDictionary(locale);
  const home = localizedPath("/", locale);
  const downloads = await latestDownloads();
  return (
    <>
      <a className="skip-link btn btn-primary" href="#content">
        {d.skip}
      </a>
      <main id="content" className="freerun">
        <section className="signal">
          <header className="runwidth">
            <a href={home} className="runbrand">
              <img src="/brand/dormouse.svg" width="48" height="48" alt="" />
              Freddai
            </a>
            <nav aria-label={d.navigation}>
              <a href="#overview">Eight demos</a>
              <a href={localizedPath("/docs", locale)}>Docs</a>
              <a href={localizedPath("/blog", locale)}>Blog</a>
            </nav>
            <a className="rundown" href="#download">
              {d.cta} ↓
            </a>
          </header>
          <div className="runwidth cover">
            <div className="pitch">
              <p className="tagline">
                <i aria-hidden="true" /> {copy.free}
              </p>
              <h1>
                <span>{copy.headline}</span> {copy.missing}{" "}
                <em>
                  {copy.line}
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 400 26"
                    preserveAspectRatio="none"
                  >
                    <path
                      d="M6 21 Q184 -3 394 12 Q239 9 134 23"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="6"
                      strokeLinecap="round"
                    />
                  </svg>
                </em>
              </h1>
              <p className="definition">{copy.definition}</p>
              <p className="pitchbody">{copy.promise}</p>
              <div className="runlinks">
                <a className="rundown" href="#download">
                  {d.cta} ↓
                </a>
                <a href="https://github.com/desduvauchelle/freddai">GitHub ↗</a>
              </div>
              <div className="workswith">
                <span>{copy.worksWith}</span>
                <BrandMark brand="claude-code" />
                <BrandMark brand="codex" />
              </div>
              <p className="account">{copy.accounts}</p>
            </div>
            <Studio />
          </div>
          <div className="runwidth chapters">
            <a href="#overview">↓ Try the eight demos</a>
            <span>Illustrations with sample data</span>
          </div>
        </section>
        <PingPong />
        <section className="whatis" aria-labelledby="whatis-title">
          <div className="runwidth">
            <h2 id="whatis-title" className="whatistitle">
              {copy.whatTitle}
            </h2>
            <ul>
              {copy.whatItems.map((item) => (
                <li key={item.lead}>
                  <strong>{item.lead}</strong>
                  <span>{item.body}</span>
                </li>
              ))}
            </ul>
            <p className="whatlead">{copy.whatLead}</p>
          </div>
        </section>
        <Story />
        <LockIn />
        <section id="founder" className="signoff runwidth">
          <img
            src="/brand/denis.jpg"
            alt="Denis Duvauchelle"
            width="200"
            height="200"
            loading="lazy"
          />
          <div>
            <h2>{copy.closing}</h2>
            <p>{copy.invite}</p>
            <strong>Denis Duvauchelle · Founder</strong>
            <div className="socials">
              <a href="https://www.linkedin.com/in/desduvauchelle/">LinkedIn ↗</a>
              <a href="https://x.com/desduvauchelle">X ↗</a>
            </div>
          </div>
        </section>
        <section id="download" className="bg-base-200 py-16 lg:py-20">
          <div className="shell">
            <p className="eyebrow">{d.downloadHeading}</p>
            <h2 className="mt-4 text-3xl font-semibold tracking-tight sm:text-4xl">
              {d.downloadTitle}
            </h2>
            <p className="mt-5 max-w-2xl leading-relaxed opacity-80">
              {d.downloadBody}
            </p>
            <div className="download-grid">
              {[
                {
                  name: "Mac",
                  url: downloads.mac,
                  label: d.downloadMac,
                  detail: d.macDetail,
                  pending: d.unavailable,
                },
                {
                  name: "Linux",
                  url:
                    downloads.linuxArchive ||
                    downloads.linux ||
                    downloads.linuxDeb,
                  label: d.downloadLinux,
                  detail: d.linuxDetail,
                  pending: d.unavailable,
                },
                {
                  name: "Windows",
                  url: downloads.windows,
                  label: d.downloadWindows,
                  detail: d.windowsDetail,
                  pending: d.windowsPending,
                },
                {
                  name: "Android",
                  url: downloads.android,
                  label: d.downloadAndroid,
                  detail: d.androidDetail,
                  pending: d.unavailable,
                },
                {
                  name: "iPhone & iPad",
                  url: downloads.ios,
                  label: d.downloadIos,
                  detail: d.iosDetail,
                  pending: d.iosPending,
                },
              ].map((platform) => (
                <article key={platform.name} className="download-card">
                  <h3 className="text-xl font-semibold">{platform.name}</h3>
                  <p className="mt-3 mb-6 text-sm leading-relaxed opacity-75">
                    {platform.detail}
                  </p>
                  {platform.url ? (
                    <a
                      className="btn btn-primary mt-auto"
                      data-platform={platform.name}
                      href={platform.url}
                    >
                      {platform.label}
                    </a>
                  ) : (
                    <div className="mt-auto">
                      <button className="btn btn-outline" disabled>
                        {platform.label}
                      </button>
                      <p className="mt-3 min-h-10 text-xs leading-relaxed opacity-70">
                        {platform.pending}
                      </p>
                    </div>
                  )}
                  {platform.name === "Android" && platform.url && (
                    <a
                      className="link mt-3 text-sm"
                      href="https://github.com/desduvauchelle/freddai/blob/main/docs/android.md"
                    >
                      {d.androidSetup}
                    </a>
                  )}
                  {platform.name === "Linux" && platform.url && (
                    <a
                      className="link mt-3 text-sm"
                      href="https://github.com/desduvauchelle/freddai/blob/main/docs/linux.md"
                    >
                      {d.linuxSetup}
                    </a>
                  )}
                  {platform.name === "Linux" &&
                    downloads.linux &&
                    downloads.linuxDeb && (
                      <a
                        className="link mt-3 text-sm"
                        data-platform="Linux Debian"
                        href={downloads.linuxDeb}
                      >
                        {d.downloadDeb}
                      </a>
                    )}
                </article>
              ))}
            </div>
            <p className="mt-8 max-w-2xl text-xs leading-relaxed opacity-70">
              {d.requirements}
            </p>
          </div>
        </section>
        <section className="shell faq-section">
          <h2>{d.faqTitle}</h2>
          <div>
            {[
              [d.faqOne, d.faqOneBody],
              [d.faqTwo, d.faqTwoBody],
              [d.faqThree, d.faqThreeBody],
              [d.faqFour, d.faqFourBody],
            ].map(([question, answer]) => (
              <details key={question}>
                <summary>{question}</summary>
                <p>{answer}</p>
              </details>
            ))}
          </div>
        </section>
        <section className="shell final-cta">
          <img
            src="/brand/dormouse.svg"
            alt=""
            width="100"
            height="100"
            loading="lazy"
          />
          <h2>{d.startTitle}</h2>
          <p>{d.startBody}</p>
          <div className="runlinks">
            <a className="rundown" href="#download">
              {d.cta} ↓
            </a>
            <a href="https://github.com/desduvauchelle/freddai">GitHub ↗</a>
          </div>
        </section>
      </main>
      <SiteFooter locale={locale} dict={d} />
    </>
  );
}
