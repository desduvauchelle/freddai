import { fireEvent, screen } from "@testing-library/react";

/** InflowInbox opens on the first inbox, grouped by bucket. Tests written for the flat "All inboxes" list call this once after rendering. */
export function flatAllView(): void {
  const all = screen.queryByRole("radio", { name: "All inboxes" });
  if (all && all.getAttribute("aria-checked") !== "true") fireEvent.click(all);
  const sw = screen.queryByRole("switch", { name: "Group by bucket" }) as HTMLInputElement | null;
  if (sw?.checked) fireEvent.click(sw);
}
