import { PinControl } from "../conversation/PinControl";

/** Compact pin toggle for list rows (dashboard cards, project sheet): grey when unpinned, yellow when pinned.
 *  Rendered as a sibling of the row's open button so a click never opens the thread. */
export function ThreadRowPin({ pinned, onToggle }: { pinned: boolean; onToggle: (pinned: boolean) => void }) {
  return <span className="thread-row-pin" onClick={e => e.stopPropagation()}>
    <PinControl className="row-pin" iconSize={12} pinned={pinned} onToggle={onToggle} />
  </span>;
}
