"use client";

import { useEffect, useState } from "react";

const key = "freddai.analytics";
type TagWindow = Window & {
  dataLayer?: unknown[];
  gtag?: (...args: unknown[]) => void;
};
export function AnalyticsChoice({ id }: { id?: string }) {
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState("");
  const valid = id && /^G-[A-Z0-9]+$/.test(id);
  useEffect(() => {
    if (!valid) return;
    try {
      setEnabled(localStorage.getItem(key) === "yes");
    } catch {
      setError("Analytics off. Browser storage unavailable.");
    }
  }, [valid]);
  useEffect(() => {
    if (!enabled || !valid) return;
    const w = window as TagWindow;
    if (
      !w.gtag &&
      !document.querySelector('script[src*="googletagmanager.com"]')
    ) {
      w.dataLayer ??= [];
      w.gtag = function () {
        w.dataLayer!.push(arguments);
      };
      w.gtag("js", new Date());
      w.gtag("config", id, {
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
        page_location: location.origin + location.pathname,
      });
      const script = document.createElement("script");
      script.src = "https://www.googletagmanager.com/gtag/js?id=" + id;
      script.async = true;
      script.onerror = () => {
        console.error("analytics_load_failed");
        setError("Analytics could not load.");
      };
      document.head.append(script);
    }
    function click(event: MouseEvent) {
      const link =
        event.target instanceof Element
          ? event.target.closest<HTMLAnchorElement>("a[data-platform]")
          : null;
      if (link)
        w.gtag?.("event", "installer_click", {
          platform: link.dataset.platform,
          send_to: id,
        });
    }
    document.addEventListener("click", click);
    return () => document.removeEventListener("click", click);
  }, [enabled, id, valid]);
  if (!valid) return null;
  return (
    <div className="py-4 text-sm">
      <button
        className="underline cursor-pointer"
        aria-pressed={enabled}
        onClick={() => {
          try {
            localStorage.setItem(key, enabled ? "no" : "yes");
            if (enabled) {
              Reflect.set(window, "ga-disable-" + id, true);
              location.reload();
            } else setEnabled(true);
          } catch {
            setError("Could not save this choice. Check browser storage.");
          }
        }}
      >
        Optional Google Analytics · {enabled ? "On" : "Off"}
      </button>{" "}
      <span role="status">{error}</span>
    </div>
  );
}
