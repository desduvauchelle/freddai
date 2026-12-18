import type { Metadata } from "next";
import { NotFoundPage } from "@/components/NotFoundPage";
import "./inner.css";

export const metadata: Metadata = { title: "Page not found | Freddai", robots: { index: false } };

// Rendered for notFound() thrown inside a locale route (docs/blog). Next 16.4.6 client-renders
// these (see README note in the report); unmatched URLs use app/not-found.tsx instead.
export default function NotFound() {
  return <NotFoundPage />;
}
