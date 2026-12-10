import { createContext } from "react";

/** The empty region of the window titlebar that page headers portal their controls into. Null where no host provides one (tests, other hosts). */
export const TitlebarSlotContext = createContext<HTMLElement | null>(null);

/** The region at the right end of the titlebar, after the agent picker and the "..." menu. Page headers portal their last control (the chat button) into it. */
export const TitlebarEndSlotContext = createContext<HTMLElement | null>(null);

/** One entry of the page's section group at the top of the titlebar "..." menu (Buckets, Sources, Activity, Automation threads). */
export interface TitlebarSection {
  testId: string;
  label: string;
  count?: number;
  /** The section the page is showing right now: aria-current="page". */
  current?: boolean;
  onSelect: () => void;
}

/** How a page hands its section entries to the host's "..." menu. Null where no host renders them (tests, other hosts). */
export const TitlebarSectionsContext = createContext<((sections: TitlebarSection[]) => void) | null>(null);
