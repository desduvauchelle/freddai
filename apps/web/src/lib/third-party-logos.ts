/**
 * Single switch for every Anthropic / OpenAI mark on the site.
 * true  -> official logo files from /brand/third-party, shown unaltered.
 * false -> each logo is replaced by the plain product name in text.
 */
export const SHOW_THIRD_PARTY_LOGOS = true;

export type ThirdPartyBrand = "claude" | "claude-code" | "codex" | "chatgpt";
export type Surface = "light" | "dark";

// ink = height multiplier so every mark shows the same visible (ink) height:
// the Codex and ChatGPT lockups carry transparent padding (ink is 66% of the file height).
type Mark = { name: string; light: string; dark: string; ratio: number; ink: number };

// ratio = intrinsic width / height of the provided SVG files.
export const THIRD_PARTY_MARKS: Record<ThirdPartyBrand, Mark> = {
  claude: {
    name: "Claude",
    light: "/brand/third-party/claude-logo-slate.svg",
    dark: "/brand/third-party/claude-logo-ivory.svg",
    ratio: 9156 / 2000,
    ink: 1,
  },
  "claude-code": {
    name: "Claude Code",
    light: "/brand/third-party/claude-code-logo-slate.svg",
    dark: "/brand/third-party/claude-code-logo-ivory.svg",
    ratio: 14552 / 2000,
    ink: 1,
  },
  codex: {
    name: "Codex",
    light: "/brand/third-party/codex-lockup-black.svg",
    dark: "/brand/third-party/codex-lockup-white.svg",
    ratio: 1638 / 611,
    ink: 1.52,
  },
  chatgpt: {
    name: "ChatGPT",
    light: "/brand/third-party/chatgpt-lockup-black.svg",
    dark: "/brand/third-party/chatgpt-lockup-white.svg",
    ratio: 1994 / 611,
    ink: 1.52,
  },
};
