import { useState, type ReactNode } from "react";
import { fireEvent, screen } from "@testing-library/react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { TitlebarSectionItems } from "../../TitlebarSectionItems";
import { TitlebarSectionsContext, type TitlebarSection } from "../../titlebar-slot";

/** Stands in for the window titlebar: the page registers its sections here and they show as the first group of a "..." menu, like ScoutDesktop does. Use as the render `wrapper`. */
export function TitlebarHost({ children }: { children: ReactNode }) {
  const [sections, setSections] = useState<TitlebarSection[]>([]);
  return (
    <TitlebarSectionsContext.Provider value={setSections}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><button type="button" data-testid="more-actions" aria-label="More actions">...</button></DropdownMenuTrigger>
        <DropdownMenuContent align="end"><TitlebarSectionItems sections={sections} /></DropdownMenuContent>
      </DropdownMenu>
      {children}
    </TitlebarSectionsContext.Provider>
  );
}

/** Opens the "..." menu the way a keyboard user does (Radix opens on Enter) and returns the trigger. */
export function openSectionsMenu(): HTMLElement {
  const trigger = screen.getByTestId("more-actions");
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
  return trigger;
}

/** Opens the menu and picks the item with this test id. */
export function pickSection(testId: string): void {
  openSectionsMenu();
  fireEvent.click(screen.getByTestId(testId));
}
