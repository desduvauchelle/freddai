import { createContext } from 'react';
/** Desktop opens local Markdown files in the side panel; mobile and web keep the read-only GeneratedFile dialog. */
export type MarkdownPanel = { open(href: string): void };
export const MarkdownPanelContext = createContext<MarkdownPanel | null>(null);
/** Local `.md` / `.markdown` reference, ignoring any `#fragment` or `?query`. */
export const isMarkdownFile = (href: string) => /\.(md|markdown)$/i.test(href.replace(/[?#].*$/, ''));
