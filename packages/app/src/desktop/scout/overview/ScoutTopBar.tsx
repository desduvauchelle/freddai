import { useContext, useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { TitlebarEndSlotContext, TitlebarSectionsContext, TitlebarSlotContext, type TitlebarSection } from "../../titlebar-slot";
import type { ScoutState } from "../types";
import { countActiveSources } from "../sources/sources-model";
import { overviewCounts, overviewItems, toCheckCount } from "./overview-model";
import "./overview.css";

/** The tab-like views the persistent top bar sits above. */
export type ScoutTopBarView = "overview" | "inflow" | "rules" | "sources" | "activity" | "feed" | "conversations";

/** The three primary views, shown as the segmented switcher at the left of the bar. */
type PrimaryView = "overview" | "inflow" | "feed";
const isPrimary = (v: ScoutTopBarView): v is PrimaryView => v === "overview" || v === "inflow" || v === "feed";

/** Every number the bar shows, from one place so the Overview and the Buckets/Sources views agree. */
export function topBarCounts(state: ScoutState, toCheck?: number) {
  const suggestedBuckets = state.buckets.buckets.filter(b => b.suggested && (!b.suggestion || b.suggestion.status === "pending"));
  return {
    checkCount: toCheck ?? toCheckCount(state, []),
    bucketCount: state.buckets.buckets.filter(b => !b.suggested).length,
    /** Same helper the Sources page uses for its "N active", so the pill and the page cannot disagree. */
    sourceCount: countActiveSources(state.items.sources),
    suggestionCount: overviewCounts(overviewItems(state)).suggestions + suggestedBuckets.length,
  };
}

/** 28px icon-only header button with a tooltip below it; the label is the accessible name. */
export function HeaderIconButton({ label, pressed, expanded, onClick, children }: { label: string; pressed?: boolean; expanded?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className="sov-icon-tool" aria-label={label} aria-pressed={pressed} aria-expanded={expanded} onClick={onClick}>{children}</button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

export interface ScoutTopBarProps {
  state: ScoutState;
  /** Which view is showing; its tab carries aria-current="page". */
  current: ScoutTopBarView;
  /** "N to check": pending host proposals + unchecked items. Defaults to the unchecked items alone. */
  toCheck?: number;
  /** Undefined together with nothing to check: no account to run with, so the button is disabled with the reason. */
  onRunInflowNow?: () => void;
  onOpenHome?: () => void;
  /** The Inflow segment: opens the inflow inbox view and starts a sync (what "Run inflow now" used to do). */
  onOpenInflow: () => void;
  onOpenBuckets?: () => void;
  onOpenSources?: () => void;
  /** Opens the Activity view (what Scout did, across all buckets). */
  onOpenActivity?: () => void;
  /** Opens the Feed view (summaries of auto-archived mail): the second segment of the view switcher. */
  onOpenFeed?: () => void;
  /** Unread Feed posts: a count pill on the Feed segment, like Inflow's. */
  feedUnread?: number;
  /** Opens the Automation threads view. Undefined where the host passes no sessions: the menu item is then not shown. */
  onOpenConversations?: () => void;
  conversationCount?: number;
  /** The last control of the titlebar (the chat button). */
  actions?: ReactNode;
}

/**
 * The header shared by every Scout view. Left: the Inflow | Feed | Overview switcher (none active on Buckets, Sources, Activity, Automation threads); the Inflow segment starts a sync and carries the to-check count.
 * The sections (Buckets, Sources, Activity, Automation threads) are the first group of the host's "..." menu: this bar hands them over through TitlebarSectionsContext.
 * `actions` (the chat button) portals into the titlebar's end slot so it is the rightmost control; without one it renders at the bar's right edge.
 */
export function ScoutTopBar(p: ScoutTopBarProps) {
  const slot = useContext(TitlebarSlotContext);
  const endSlot = useContext(TitlebarEndSlotContext);
  const setSections = useContext(TitlebarSectionsContext);
  const { checkCount, bucketCount, sourceCount } = topBarCounts(p.state, p.toCheck);
  const noPull = checkCount === 0 && !p.onRunInflowNow;
  const cur = (v: ScoutTopBarView) => p.current === v;
  const seg = (v: PrimaryView) => `sov-view-opt${p.current === v ? " sov-view-on" : ""}`;

  // The latest handlers live in a ref so the registered entries stay stable: the host only re-renders when a label, count or current section changes.
  const handlers = useRef<Record<string, (() => void) | undefined>>({});
  handlers.current = { "open-buckets": p.onOpenBuckets, "open-sources": p.onOpenSources, "open-activity": p.onOpenActivity, "open-conversations": p.onOpenConversations };
  const pick = (testId: string) => () => handlers.current[testId]?.();
  const sections: Omit<TitlebarSection, "onSelect">[] = [
    { testId: "open-buckets", label: "Buckets", count: bucketCount, current: cur("rules") },
    { testId: "open-sources", label: "Sources", count: sourceCount, current: cur("sources") },
    { testId: "open-activity", label: "Activity", current: cur("activity") },
    ...(p.onOpenConversations ? [{ testId: "open-conversations", label: "Automation threads", count: p.conversationCount ?? 0, current: cur("conversations") }] : []),
  ];
  const sectionsKey = JSON.stringify(sections);
  useEffect(() => {
    if (!setSections) return;
    setSections((JSON.parse(sectionsKey) as Omit<TitlebarSection, "onSelect">[]).map(x => ({ ...x, onSelect: pick(x.testId) })));
    return () => setSections([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `pick` only reads the handlers ref
  }, [setSections, sectionsKey]);

  const actions = p.actions ? <div className="scout-overview-actions">{p.actions}</div> : null;
  const bar = (
    <TooltipProvider>
      <nav className="sov-top" aria-label="Scout sections" data-testid="scout-topbar" data-tauri-drag-region={slot ? true : undefined}>
        <div className="sov-views" role="group" aria-label="Scout views">
          <button type="button" className={seg("inflow")} data-testid="open-inflow" aria-current={cur("inflow") ? "page" : undefined} disabled={noPull} title={noPull ? "No agent account is set up to run the inflow" : undefined} onClick={p.onOpenInflow}>
            Inflow{checkCount > 0 && <span className="sov-inflow-count" data-testid="inflow-pill">{checkCount}</span>}
          </button>
          {p.onOpenFeed && <button type="button" className={seg("feed")} data-testid="open-feed" aria-current={cur("feed") ? "page" : undefined} onClick={p.onOpenFeed}>Feed{(p.feedUnread ?? 0) > 0 && <span className="sov-inflow-count" data-testid="feed-unread-pill">{p.feedUnread}</span>}</button>}
          <button type="button" className={seg("overview")} data-testid="open-overview" aria-current={cur("overview") ? "page" : undefined} onClick={p.onOpenHome}>Overview</button>
        </div>
        {!endSlot && actions}
      </nav>
      {endSlot && actions && createPortal(<div className="sov sov-in-titlebar-end">{actions}</div>, endSlot)}
    </TooltipProvider>
  );
  // Inside the window titlebar the bar has no strip of its own: its controls are portaled into the titlebar's slots.
  return slot ? createPortal(<div className="sov sov-in-titlebar">{bar}</div>, slot) : bar;
}
