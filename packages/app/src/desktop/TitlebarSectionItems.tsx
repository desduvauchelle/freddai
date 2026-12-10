import { DropdownMenuItem, DropdownMenuSeparator } from "@freddai/ui/components/dropdown-menu";
import type { TitlebarSection } from "./titlebar-slot";

/** The page's sections as the first group of the titlebar "..." menu, followed by a separator. Renders nothing while the page has none. */
export function TitlebarSectionItems({ sections }: { sections: TitlebarSection[] }) {
  if (sections.length === 0) return null;
  return (
    <>
      {sections.map(sec => (
        <DropdownMenuItem key={sec.testId} data-testid={sec.testId} aria-current={sec.current ? "page" : undefined} onSelect={sec.onSelect}>
          {sec.label}{sec.count !== undefined && <span className="sov-menu-count">{sec.count}</span>}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
    </>
  );
}
