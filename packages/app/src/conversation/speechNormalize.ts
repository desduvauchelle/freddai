/** Small clean-up applied to text right before it is spoken (read-aloud and call chunks): things a voice reads badly. */

const URL_RE = /(?:https?:\/\/|www\.)[^\s<>)\]]+/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** 12+ hex characters containing both a letter and a digit (hashes, object ids); plain long numbers are left alone. */
const HEX_RE = /\b(?:0x)?(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/gi;
/** 16+ base64/url-safe characters with a letter and a digit (tokens, ids). Ordinary long words have no digit. */
const TOKEN_RE = /(?<![\w./-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{16,}(?![\w/-])/g;
const EMOJI_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}️‍⃣]/gu;

/** Replaces one path-looking token with its last segment ("/a/b/c.ts" -> "c.ts"); other tokens are returned as-is. */
function pathToken(token: string): string {
  const m = /^([("'`[]*)(.*?)([)"'`\],.;:!?]*)$/.exec(token);
  if (!m) return token;
  const [, lead, core, trail] = m;
  if (!core.includes("/") || core.includes("://")) return token;
  const segments = core.split("/").filter(Boolean);
  if (!segments.length) return token;
  const slashes = core.split("/").length - 1;
  const last = segments[segments.length - 1];
  const hasExt = /\.[A-Za-z][A-Za-z0-9]{0,5}$/.test(last);
  if (segments.every(s => /^\d+$/.test(s))) return token; // dates, ratios: 2024/12/09, 24/7
  if (!(slashes >= 2 || slashes === 1 && hasExt && !/^\d/.test(segments[0]))) return token;
  return `${lead}${last}${trail}`;
}

export function normalizeForSpeech(text: string): string {
  return text
    .replace(URL_RE, "link")
    .replace(UUID_RE, "an ID")
    .replace(HEX_RE, "an ID")
    .replace(TOKEN_RE, "an ID")
    .split(/(\s+)/).map(part => /\S/.test(part) ? pathToken(part) : part).join("")
    .replace(/\b(e)\.g\.(,?)/gi, (_m, e: string, comma: string) => `${e === "E" ? "For" : "for"} example${comma}`)
    .replace(/\b(i)\.e\.(,?)/gi, (_m, i: string, comma: string) => `${i === "I" ? "That" : "that"} is${comma}`)
    .replace(EMOJI_RE, "")
    .replace(/\s*→\s*/g, " to ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.;:!?])/g, "$1")
    .trim();
}
