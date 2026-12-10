import { useRef, useState, type ReactNode } from "react";
import { burstSparklesAt } from "../motion/particles";
import { claimChipEntry, wigglePaperclip } from "../motion/drop-fx";
import { useFlipEnter } from "../motion/useFlipEnter";

/** A pending attachment card. Entering the composer: drops fly from the drop point, picker adds rise; both squash on arrival. */
export function AttachmentChip({ id, className, title, children }: { id: string; className?: string; title?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [entry] = useState(() => claimChipEntry(id));
  useFlipEnter(ref, {
    enabled: !!entry, from: entry?.from, delay: entry?.delay,
    onArrive: el => { if (!entry?.dropped) return; burstSparklesAt(el, { count: 5 }); wigglePaperclip(el); },
  });
  return <div ref={ref} className={className} title={title}>{children}</div>;
}
