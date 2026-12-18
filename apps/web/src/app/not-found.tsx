import type { Metadata } from "next";
import { NotFoundPage } from "@/components/NotFoundPage";
import "./globals.css";
import "./[locale]/inner.css";

export const metadata: Metadata = { title: "Page not found | Freddai", robots: { index: false } };

// Unmatched URLs (e.g. /this-page-does-not-exist). Next wraps this in its own <html>/<body>
// because the app has no root layout, so the body is server-rendered without JavaScript.
// No theme init script here: it would change <html> before hydration and trigger a mismatch;
// ThemePicker applies the saved theme right after hydration.
export default function NotFound() {
  return <NotFoundPage />;
}
