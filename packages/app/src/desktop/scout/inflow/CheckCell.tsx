import { memo, useLayoutEffect, useRef } from "react";

/**
 * The left checkbox cell: the whole ~40px-wide, full-height cell toggles the selection (not just the 15px box) and never lets the click
 * reach the row, so a near miss selects instead of opening the email.
 * Memoised: a list of these re-renders only the cells whose own props changed (callers pass a stable `onToggle`).
 * `indeterminate` is a DOM property, set after every render of the cell (a click clears it natively).
 */
export const CheckCell = memo(function CheckCell({ checked, indeterminate, disabled, label, onToggle }: { checked: boolean; indeterminate?: boolean; disabled?: boolean; label: string; onToggle(on: boolean): void }) {
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { if (input.current) input.current.indeterminate = !!indeterminate; });
  return (
    <span className="inb-checkcell" data-testid="check-cell" onClick={e => { e.stopPropagation(); if (!disabled) onToggle(!checked); }}>
      <input type="checkbox" className="inb-check" aria-label={label} checked={checked} disabled={disabled} ref={input}
        onClick={e => e.stopPropagation()} onChange={e => onToggle(e.target.checked)} />
    </span>
  );
});
