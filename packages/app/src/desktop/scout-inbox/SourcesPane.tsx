import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { SourcesView, type PullStatus } from "./SourcesView";
import { mockSources } from "./mock-sources";
import { mergeHarnesses, type ReadbackSession } from "./sources-model";
import { loadScoutSourcesFile, type ScoutInboxRaw, type ScoutSourcesLoad } from "./source";
import type { ScoutSourcesFile, SourceHarness } from "./types";
import type { Workspace } from "../scout/types";

export interface SourcesPaneProps {
  workspaces: Workspace[];
  /** True when the inbox itself comes from scout-inbox.json (never show sample harnesses next to real mail). */
  live: boolean;
  sources?: ScoutSourcesFile;
  embedded?: ScoutSourcesFile;
  accounts?: { id: string; name: string; provider: string; color?: string }[];
  readSources?: () => Promise<ScoutInboxRaw>;
  onAskHarness?: (account: string) => Promise<string | void> | void;
  sessions?: ReadbackSession[];
  onWatchThreads?: (ids: string[]) => void;
  onSaveSources?: (file: ScoutSourcesFile) => Promise<void>;
  onRunTriage?: (account: string, prompt: string) => Promise<string | void>;
  filePath?: string;
  onPullFinished?: () => void;
  handledPulls?: MutableRefObject<Set<string>>;
  pullApiRef?: MutableRefObject<((account: string) => Promise<void>) | null>;
  pullStatusRef?: MutableRefObject<PullStatus | null>;
  onPullFailed?: (message: string) => void;
  autoApi?: Parameters<typeof import("./sources-model").loadBucketActivation>[0];
  onPullTargets?: (targets: { account: string; name: string; provider: string }[]) => void;
  onHarnessesChange?: (harnesses: SourceHarness[]) => void;
  askApiRef?: MutableRefObject<((account: string) => Promise<void>) | null>;
}

/** Resolves the harness list (prop, then scout-sources.json, then the copy embedded in the inbox file, then sample data) and renders it. */
export function SourcesPane({ sources, embedded, accounts, readSources, live, ...rest }: SourcesPaneProps) {
  const [load, setLoad] = useState<ScoutSourcesLoad | undefined>();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (sources) return;
    void loadScoutSourcesFile({ read: readSources }).then(r => { if (alive.current) setLoad(r); });
  }, [sources, readSources]);

  if (!sources && !load) return <p className="sin-empty" role="status">Loading sources…</p>;
  const file = sources ?? (load?.kind === "live" ? load.file : undefined) ?? embedded ?? (live ? undefined : mockSources);
  const harnesses = mergeHarnesses(file?.harnesses, accounts);
  return <>
    {!sources && load?.kind === "error" && <div className="sin-source-banner sin-source-banner--error" role="alert"><span className="sin-source-banner__dot" aria-hidden="true" /><span className="sin-source-banner__text">Couldn't read scout-sources.json: {load.message}</span></div>}
    <SourcesView harnesses={harnesses} {...rest} />
  </>;
}
