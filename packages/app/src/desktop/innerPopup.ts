/** True while a non-Radix popup (composer autocomplete, menu, combobox) inside a sheet is open and should consume Escape itself. */
export function innerPopupOpen(root: ParentNode): boolean {
  return !!root.querySelector('[role="listbox"], [role="menu"], [role="combobox"][aria-expanded="true"], textarea[aria-expanded="true"]');
}
