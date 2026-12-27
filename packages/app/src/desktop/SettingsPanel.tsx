import { useEffect, useRef, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { ScrollArea } from "@freddai/ui/components/scroll-area";
import { Separator } from "@freddai/ui/components/separator";
import { Tabs, TabsContent } from "@freddai/ui/components/tabs";
import { SettingsTabStrip } from "../settings-tabs/SettingsTabStrip";
import { SETTINGS_TABS, type SettingsTabId } from "../settings-tabs/tabs";
import { Button } from "@freddai/ui/components/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@freddai/ui/components/dialog";

/** Every settings page, by tab. The page ids are the app's routes, so deep links open the right tab by themselves. */
const pages = {
  agents: [
    { id: "settings", label: "Agents & accounts" },
    { id: "agentconfig", label: "Agent config" },
    { id: "skills", label: "Skills" },
    { id: "commander", label: "Commander" },
    { id: "scout", label: "Scout sources" },
    { id: "scoutmodel", label: "Scout model" },
  ],
  general: [
    { id: "projects", label: "Projects" },
    { id: "threads", label: "Thread display" },
    { id: "schedules", label: "Schedules" },
    { id: "crm", label: "Contacts" },
    { id: "import", label: "Import sessions" },
  ],
  voice: [{ id: "voice", label: "Voice" }],
  notifications: [{ id: "notifications", label: "Notifications" }],
  connections: [
    { id: "google", label: "Connected accounts" },
    { id: "mcp", label: "MCP connections" },
    { id: "weblogins", label: "Website logins" },
    { id: "companion", label: "Devices & satellite" },
  ],
  appearance: [{ id: "appearance", label: "Appearance" }],
  advanced: [
    { id: "background", label: "Background work" },
    { id: "screengrab", label: "Screen grab" },
    { id: "updates", label: "Updates" },
    { id: "help", label: "Keyboard shortcuts" },
  ],
} as const satisfies Record<SettingsTabId, readonly { id: string; label: string }[]>;
type Section = typeof pages[SettingsTabId][number]["id"];
const tabOf = (section: string): SettingsTabId => SETTINGS_TABS.find(tab => pages[tab.id].some(item => item.id === section))?.id ?? "agents";

// Table-heavy pages that should use the full content width instead of the form-width column.
const WIDE_SECTIONS: ReadonlySet<string> = new Set(["skills"]);

export function SettingsPanel({ page, open, current, title, description, assistantName = "Master Chief", onNavigate, onClose, onRestoreFocus, trail, children }: {
  page: boolean;
  /** The configured assistant name; labels the assistant's settings entry. */
  assistantName?: string;
  open: boolean;
  current: string;
  title: ReactNode;
  description: ReactNode;
  onNavigate: (section: Section) => void;
  onClose: () => void;
  onRestoreFocus: () => void;
  /** A page nested under a section (e.g. one project under Projects): the section crumb becomes a link back to its list. */
  trail?: { parent: Section; name: ReactNode };
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  // Picking a tab or section keeps focus there, so the arrow keys go on working; any other way in moves focus to the page heading.
  const picked = useRef(false);
  useEffect(() => { if (page && !picked.current) heading.current?.focus(); picked.current = false; }, [page, current]);
  // Going back to a tab returns to the section last open in it.
  const last = useRef<Partial<Record<SettingsTabId, Section>>>({});
  const active = current === "accounts" || current === "usage" || current === "models" ? "settings" : current === "project" ? "projects" : current;
  const tab = tabOf(active);
  useEffect(() => { if (page) last.current[tab] = active as Section; }, [page, tab, active]);
  if (!page) return <Dialog open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <DialogContent className="capture-panel native-dialog" onCloseAutoFocus={event => { event.preventDefault(); onRestoreFocus(); }}>
      <ScrollArea viewportProps={{ style: { maxHeight: "calc(85dvh - 3rem)" }, "aria-label": "Dialog content" }}><div className="grid gap-4 pr-3">
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      {children}
      </div></ScrollArea>
    </DialogContent>
  </Dialog>;
  const go = (section: Section) => { if (section === active && section === current) return; picked.current = true; onNavigate(section); };
  return <main className="settings-page flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
    <Tabs className="min-h-0 min-w-0 flex-1 gap-0" value={tab} onValueChange={next => go(last.current[next as SettingsTabId] ?? pages[next as SettingsTabId][0].id)}>
      <nav aria-label="Settings sections" className="shrink-0">
        <div className="flex items-center border-b">
          <Button variant="ghost" size="sm" className="ml-3 shrink-0" onClick={onClose}><ArrowLeft />Back to threads</Button>
          <SettingsTabStrip value={tab} />
        </div>
        {pages[tab].length > 1 && <div className="settings-section-row" role="group" aria-label={SETTINGS_TABS.find(item => item.id === tab)!.label}>
          {pages[tab].map(item => <Button key={item.id} variant={active === item.id ? "secondary" : "ghost"} size="sm" aria-current={active === item.id ? "page" : undefined} onClick={() => go(item.id)}>{item.id === "commander" ? assistantName : item.label}</Button>)}
        </div>}
      </nav>
      <TabsContent value={tab} className="flex min-h-0 flex-col" tabIndex={-1}>
        <ScrollArea key={active} className="min-h-0 flex-1" viewportProps={{ id: "settings-content", "aria-label": "Settings content" }}>
          <div className={`mx-auto w-full space-y-6 p-6 md:px-10 md:py-8 ${WIDE_SECTIONS.has(current) ? "max-w-none" : "max-w-4xl"}`}>
            <div className="space-y-2"><h1 className="text-2xl font-semibold tracking-tight outline-none" tabIndex={-1} ref={heading}>{title}</h1><p className="text-sm text-muted-foreground">{description}</p></div>
            <Separator />
            <div className="settings-form space-y-6">{children}</div>
          </div>
        </ScrollArea>
      </TabsContent>
    </Tabs>
  </main>;
}
