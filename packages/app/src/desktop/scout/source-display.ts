import type { Source } from "./types";

/** The user's nickname for a source, trimmed; undefined when unset or blank. */
export const sourceNickname = (s: Pick<Source, "nickname"> | undefined): string | undefined => s?.nickname?.trim() || undefined;

/**
 * How a source is named anywhere outside its Sources-tab row: the user's nickname when set, otherwise `fallback`
 * (default: the full label such as "Gmail · me@x.com"). The Sources row itself shows the full identity plus the nickname field.
 */
export const sourceDisplayName = (s: Pick<Source, "nickname" | "label">, fallback: string = s.label): string => sourceNickname(s) ?? fallback;

/** An inbox's name in Scout's workspace views: its nickname, else its label, else its address. */
export const inboxName = (s: Pick<Source, "nickname" | "label" | "account">): string => sourceNickname(s) ?? (s.label?.trim() || s.account);
