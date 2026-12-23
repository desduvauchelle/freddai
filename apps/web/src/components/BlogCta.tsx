import type { Dictionary } from "@/i18n";
import { localizedPath } from "@/lib/i18n-utils";

/** Closing download call-to-action for blog articles. Server component, no JS. */
export function BlogCta({ locale, dict }: { locale: string; dict: Dictionary }) {
  return (
    <aside className="bcta" aria-labelledby="bcta-title">
      <div className="bcta-text">
        <p className="bcta-eyebrow">{dict.blogCtaEyebrow}</p>
        <h2 id="bcta-title">{dict.blogCtaTitle}</h2>
        <p className="bcta-body">{dict.blogCtaBody}</p>
        <div className="bcta-actions">
          <a className="bcta-primary" href={`${localizedPath("/", locale)}#download`}>
            {dict.blogCtaDownload} <span aria-hidden="true">↓</span>
          </a>
          <a
            className="bcta-secondary"
            href="https://github.com/desduvauchelle/freddai"
          >
            {dict.blogCtaGithub} <span aria-hidden="true">↗</span>
          </a>
        </div>
        <p className="bcta-note">{dict.blogCtaNote}</p>
      </div>
      <img
        className="bcta-mascot"
        src="/brand/dormouse.svg"
        alt=""
        width="132"
        height="132"
        loading="lazy"
      />
    </aside>
  );
}
