import type { Proposal } from "./auto-api";
import type { Item } from "./types";
import { needsYou } from "./overview/overview-model";

/** Why an item needs the user and what to do about it. Pure: derived from the item and its host proposal only. */
export interface Attention {
  kind: "failed" | "stopped" | "your_call" | "follow_through" | "unknown";
  /** One line for the Overview row, about 60 characters at most, no trailing period. */
  short: string;
  /** Banner heading. */
  title: string;
  /** The full, untruncated reason. */
  detail?: string;
  /** One plain sentence: what the user should do. */
  todo: string;
}

const FAILED_LABEL = /could not finish\s*$/i;
const SHORT_REASON_MAX = 45;

/** First sentence of `text`, cut at a word boundary to about `max` characters with an ellipsis. */
function firstSentence(text: string, max = SHORT_REASON_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = flat.search(/[.!?](\s|$)/);
  const sentence = (end >= 0 ? flat.slice(0, end) : flat).trim();
  if (sentence.length <= max) return sentence;
  const cut = sentence.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, "")}…`;
}

function failureOf(item: Item, proposal?: Proposal): { detail?: string } | null {
  const last = item.timeline?.length ? item.timeline[item.timeline.length - 1] : undefined;
  const timelineFailed = !!last && FAILED_LABEL.test(last.label);
  const stepError = proposal?.results.find(r => r.state === "failed");
  if (proposal?.state !== "failed" && !timelineFailed) return null;
  const detail = stepError?.error?.trim() || (timelineFailed ? last?.detail?.trim() : undefined) || undefined;
  return { detail };
}

/** Null when the item does not need the user. Never blank for one that does: "unknown" says no reason was recorded. */
export function attentionOf(item: Item, proposal?: Proposal): Attention | null {
  if (!needsYou(item)) return null;

  const failure = failureOf(item, proposal);
  if (failure) {
    return {
      kind: "failed",
      short: failure.detail ? `Couldn't finish: ${firstSentence(failure.detail)}` : "Couldn't finish (no error recorded)",
      title: "The automation could not finish",
      detail: failure.detail ?? "The automation failed, but no error text was recorded.",
      todo: "Do it yourself, then mark it done, or dismiss it.",
    };
  }

  const stop = (item.stoppedFor ?? proposal?.stop_reason)?.trim();
  if (stop) {
    return {
      kind: "stopped",
      short: `Stopped: ${firstSentence(stop, 50)}`,
      title: "Stopped for you",
      detail: item.myCall ? `${stop}\nSuggested: ${item.myCall.summary}` : stop,
      todo: "Check it, then approve or dismiss.",
    };
  }

  if (item.myCall) {
    return {
      kind: "your_call",
      short: `Waiting for your OK: ${item.myCall.label}`,
      title: "Waiting for your OK",
      detail: item.myCall.summary,
      todo: "Approve it in the Inflow check, or dismiss.",
    };
  }

  if (item.status === "needs_review" && item.followThrough) {
    return {
      kind: "follow_through",
      short: "Approved: confirm it got done",
      title: "Confirm it got done",
      todo: "You approved this with follow-through on. Check the result, then mark it done.",
    };
  }

  return {
    kind: "unknown",
    short: "Needs your review (no reason recorded)",
    title: "Needs your review",
    todo: "No reason was recorded for this item. Open it, then mark it done or dismiss.",
  };
}
