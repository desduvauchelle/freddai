import { useContext, useEffect, useId, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronRight, GripVertical, Plus, X } from "lucide-react";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Badge } from "@freddai/ui/components/badge";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { Switch } from "@freddai/ui/components/switch";
import { Textarea } from "@freddai/ui/components/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@freddai/ui/components/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import type { Bucket, BucketStep, Item, ScoutState, SnoozeRule, Source, StepKind, Workspace } from "../types";
import { ActivationStrip } from "../buckets/ActivationStrip";
import { DRAFT_TEXT_REQUIRED, FEED_HIGHLIGHT_HINT, FORWARD_WAITS, fromLocalInput, hasPrecedingDraft, LABEL_NAME_REQUIRED, NOTE_INSTRUCTIONS_HINT, parseRecipients, recipientsProblem, SEND_TEXT_REQUIRED, SEND_WAITS, SNOOZE_AT_FUTURE, SNOOZE_RULE_LABEL, SNOOZE_RULES, SNOOZE_SCOUT_ONLY, stepConfigProblems, stepConfigText, toLocalInput } from "../buckets/editor-model";
import { useStepInfo } from "../buckets/StepInfoCard";
import { SKILL_SAFEGUARD, STEP_INFO } from "../buckets/step-info";
import { stepUnavailable, SUPPORTED_STEPS, type ScoutAuto } from "../buckets/auto-model";
import { isStepEnabled, toggleStep } from "../buckets/bucket-model";
import { RunNow } from "./RunNow";
import { RunLog } from "./RunLog";
import { ExamplesColumn } from "./ExamplesColumn";
import { BucketInboxes } from "./BucketInboxes";
import { bucketInboxes, inboxShortName, removedInboxesText } from "../inbox-filter";
import "../inbox-filter.css";
import { SkillStepPanel } from "./SkillStepPanel";
import { ModelListField, ScoutModelPickerContext } from "./ModelListField";
import { normalizeStepModels } from "../step-models";
import { agentDisplayName } from "../../types";
import { type AgentAccountRef } from "../sources/sources-model";
import { isPendingSuggestion, makeStep, patchStep, removeStep, reorderByIds, stepLabelFor } from "./rules-model";
import { sourceDisplayName } from "../source-display";
import { isNoteProposal, noteProposalContent, type ProposalView } from "../proposals/proposals-model";

export interface RulesBucketEditorProps {
  state: ScoutState;
  bucket: Bucket;
  auto?: ScoutAuto;
  /** Host proposals; a pending note update (`note:<id>`) of this bucket shows in its note section. */
  proposals?: ProposalView[];
  /** Every edit goes through here (same store path as the old editor). The page reports failures loudly. */
  onChange(next: Bucket): void;
  onApprove(): void;
  onDismiss(): void;
  /** Danger zone: resolves to an error message, or undefined once the bucket is gone. Absent = no danger zone. */
  onDelete?(bucket: Bucket): Promise<string | undefined>;
  /** Reloads Scout state after a manual run so handled items leave the Inflow. */
  onRunFinished?(): void | Promise<void>;
  /** Goes to the to-check list where Baby monitor proposals are approved. */
  onReviewProposals?(): void;
  /** Opens Scout's Sources page (the "no active sources" warning links to it). */
  onOpenSources?(): void;
  /** Opens Settings > Scout model (the "no rules and no Scout model" warning links to it). */
  onOpenScoutModel?(): void;
  /** Freddai agent accounts, to name the agent behind a source. */
  accounts?: AgentAccountRef[];
  /** Show visible "Name" and "Description" labels over the two fields (the drawer does; the bucket page uses the heading look). */
  labelledFields?: boolean;
  /** Reports the name validation message (an empty name is not saved), or undefined once it is valid again, so a host's Save can refuse. */
  onNameError?(message: string | undefined): void;
  /** Reports the messages of enabled label / draft-reply steps that have no label name / reply text (empty = all fine), so a host's Save can refuse. */
  onStepErrors?(messages: string[]): void;
  /**
   * Gives the editor the tabbed "Activity / Sample data" section under the two columns (the bucket page). Absent (the create drawer, which has its own examples column):
   * the activity log is shown inline and there are no tabs.
   */
  sampleData?: SampleDataProps;
  /**
   * The create/edit drawer: the section under the two columns is two tabs, "Examples" (the default, the compact All / Positive / Negative column) and "Activity".
   * `items` are the bucket's positive example mails. Ignored when `sampleData` is set.
   */
  examplesTabs?: { items: Item[]; onOpenItem?(itemId: string): void };
}

export interface SampleDataProps {
  /** Recent mail from the bucket's inboxes (newest first). */
  items: Item[];
  /** Opens a mail in the item panel. */
  onOpenItem?(itemId: string): void;
  /** Runs a mail sync (the empty state offers it). */
  onSync?(): void;
  syncing?: boolean;
}

type MainTab = "activity" | "sample";
/** The tab each bucket was last on, for this session (module scope: the editor remounts when another bucket is picked). */
const tabMemory = new Map<string, MainTab>();

const NAME_REQUIRED = "Name can't be empty";

/** Idle time after the last keystroke before a text edit is saved. */
const AUTOSAVE_MS = 600;

/**
 * A save makes the page re-lay out (the run panel and the readiness line change height). If it runs between a button's
 * pointerdown and pointerup, the button moves out from under the pointer and the click is lost. So saves wait for the pointer to be released.
 * Not preventDefault on mousedown: focus and keyboard behaviour stay as they are.
 */
let pointerIsDown = false;
const afterPointer = new Set<() => void>();
let pointerListening = false;
function listenPointer() {
  if (pointerListening || typeof document === "undefined") return;
  pointerListening = true;
  document.addEventListener("pointerdown", () => { pointerIsDown = true; }, true);
  const up = () => { pointerIsDown = false; const run = [...afterPointer]; afterPointer.clear(); for (const f of run) f(); };
  document.addEventListener("pointerup", up, true);
  document.addEventListener("pointercancel", up, true);
}
/** Runs `fn` now, or once the pointer button is released if one is held down. The same `fn` queued twice runs once. */
function runAfterPointer(fn: () => void) {
  listenPointer();
  if (pointerIsDown) afterPointer.add(fn); else fn();
}

/** Saves a text edit shortly after typing stops, and returns `flush` for onBlur. Both wait out a held pointer button (see above). */
function useAutosave(value: string, saved: string, commit: () => void) {
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const run = useRef(() => commitRef.current()).current;
  useEffect(() => {
    if (value === saved) return;
    const t = setTimeout(() => runAfterPointer(run), AUTOSAVE_MS);
    return () => clearTimeout(t);
  }, [value, saved, run]);
  useEffect(() => () => { afterPointer.delete(run); }, [run]);
  return () => runAfterPointer(run);
}

/** Mirrors a saved prop into local text, but never overwrites what the user is typing while the field has focus. */
function useSyncUnlessFocused(ref: RefObject<HTMLElement | null>, saved: string, set: (v: string) => void, deps: unknown[]) {
  useEffect(() => { if (ref.current && document.activeElement === ref.current) return; set(saved); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** Fields of a "Keep a note updated" step: instructions (required), note title, workspace. */
function NoteStepFields({ step, bucket, workspaces, onChange, pendingNote, onReview }: { step: BucketStep; bucket: Bucket; workspaces: Workspace[]; onChange(next: Bucket): void; pendingNote?: ProposalView; onReview?(): void }) {
  const id = `note-${step.id}`;
  const [instr, setInstr] = useState(step.detail ?? "");
  const [title, setTitle] = useState(step.noteTitle ?? "");
  const instrRef = useRef<HTMLTextAreaElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  useSyncUnlessFocused(instrRef, step.detail ?? "", setInstr, [step.detail]);
  useSyncUnlessFocused(titleRef, step.noteTitle ?? "", setTitle, [step.noteTitle]);
  const commitInstr = () => { if (instr !== (step.detail ?? "")) onChange(patchStep(bucket, step.id, { detail: instr })); };
  const commitTitle = () => { if (title !== (step.noteTitle ?? "")) onChange(patchStep(bucket, step.id, { noteTitle: title.trim() || undefined })); };
  const flushInstr = useAutosave(instr, step.detail ?? "", commitInstr);
  const flushTitle = useAutosave(title, step.noteTitle ?? "", commitTitle);
  const empty = !instr.trim();
  return (
    <div className="rl-step-panel rl-note" data-testid={`note-fields-${step.id}`}>
      {pendingNote && (
        <div className="rl-note-pending" role="status" data-testid={`note-pending-${step.id}`}>
          <span>A proposed update is waiting for your approval.</span>
          {onReview ? <Button size="sm" variant="outline" onClick={onReview}>Review proposed update</Button> : <span className="rl-muted">Open the to-check list to approve it.</span>}
        </div>
      )}
      <label className="rl-field" htmlFor={`${id}-instr`}>Instructions</label>
      <Textarea ref={instrRef} id={`${id}-instr`} rows={4} maxLength={2000} placeholder={NOTE_INSTRUCTIONS_HINT} aria-invalid={empty || undefined} value={instr} onChange={e => setInstr(e.target.value)}
        onBlur={flushInstr} />
      {empty && <p className="rl-warn" role="alert" data-testid="note-instructions-required">Write what to keep and what to drop</p>}
      <label className="rl-field" htmlFor={`${id}-title`}>Note title</label>
      <Input ref={titleRef} id={`${id}-title`} placeholder={bucket.name || "Bucket name"} value={title} onChange={e => setTitle(e.target.value)}
        onBlur={flushTitle} />
      <label className="rl-field" htmlFor={`${id}-workspace`}>Workspace</label>
      <select id={`${id}-workspace`} className="rl-select" value={step.noteWorkspaceId ?? ""} onChange={e => onChange(patchStep(bucket, step.id, { noteWorkspaceId: e.target.value || undefined }))}>
        <option value="">{bucket.workspaceId ? `Bucket's workspace (${workspaces.find(w => w.id === bucket.workspaceId)?.name ?? "unknown"})` : "Bucket's workspace (none)"}</option>
        {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
    </div>
  );
}

/** Fields of a "Show in Feed" step: what the summary should pick out (stored in the step's `detail`), plus a hint when no Archive step keeps these emails out of the inbox. */
function FeedStepFields({ step, bucket, onChange }: { step: BucketStep; bucket: Bucket; onChange(next: Bucket): void }) {
  const id = `feed-${step.id}`;
  const [text, setText] = useState(step.detail ?? "");
  const ref = useRef<HTMLTextAreaElement>(null);
  useSyncUnlessFocused(ref, step.detail ?? "", setText, [step.detail]);
  const commit = () => { if (text !== (step.detail ?? "")) onChange(patchStep(bucket, step.id, { detail: text })); };
  const flush = useAutosave(text, step.detail ?? "", commit);
  const hasArchive = bucket.steps.some(s => s.kind === "archive" && isStepEnabled(s));
  return (
    <div className="rl-step-panel rl-feed" data-testid={`feed-fields-${step.id}`}>
      <label className="rl-field" htmlFor={`${id}-highlight`}>What to highlight</label>
      <Textarea ref={ref} id={`${id}-highlight`} rows={3} maxLength={2000} placeholder={FEED_HIGHLIGHT_HINT} value={text} onChange={e => setText(e.target.value)} onBlur={flush} />
      {!hasArchive && (
        <p className="rl-muted" data-testid={`feed-archive-hint-${step.id}`}>
          Add an Archive step so these skip your inbox.{" "}
          <Button size="sm" variant="outline" onClick={() => onChange({ ...bucket, steps: [...bucket.steps, makeStep("archive")] })}>Add Archive step</Button>
        </p>
      )}
    </div>
  );
}

/**
 * A required single text value stored in the step's `detail`: the label name of a label step, the reply text of a draft-reply step.
 * (The host uses a draft step's detail as the literal draft body, so there is no placeholder in it.)
 */
function DetailStepFields({ step, bucket, onChange, kind }: { step: BucketStep; bucket: Bucket; onChange(next: Bucket): void; kind: "label" | "draft_reply" }) {
  const id = `${kind}-${step.id}`;
  const saved = stepConfigText(step);
  const [text, setText] = useState(saved);
  const ref = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  useSyncUnlessFocused(ref, saved, setText, [saved]);
  const commit = () => { if (text !== saved) onChange(patchStep(bucket, step.id, { detail: text })); };
  const flush = useAutosave(text, saved, commit);
  const empty = !text.trim();
  const off = step.enabled === false;
  return (
    <div className="rl-step-panel" data-testid={`${kind}-fields-${step.id}`}>
      {kind === "label" ? (
        <>
          <label className="rl-field" htmlFor={`${id}-detail`}>Label name</label>
          <Input ref={ref} id={`${id}-detail`} placeholder="e.g. Receipts" aria-invalid={(empty && !off) || undefined} value={text} onChange={e => setText(e.target.value)} onBlur={flush} />
          {empty && !off && <p className="rl-warn" role="alert" data-testid={`${kind}-required-${step.id}`}>{`Step "${step.label}": ${LABEL_NAME_REQUIRED}`}</p>}
        </>
      ) : (
        <>
          <label className="rl-field" htmlFor={`${id}-detail`}>Reply text</label>
          <Textarea ref={ref} id={`${id}-detail`} rows={4} maxLength={4000} placeholder="The exact text of the reply" aria-invalid={(empty && !off) || undefined} value={text} onChange={e => setText(e.target.value)} onBlur={flush} />
          <p className="rl-muted">The draft is saved to your Gmail drafts. It is never sent.</p>
          {empty && !off && <p className="rl-warn" role="alert" data-testid={`${kind}-required-${step.id}`}>{`Step "${step.label}": ${DRAFT_TEXT_REQUIRED}`}</p>}
        </>
      )}
    </div>
  );
}

/** Snooze: when the item comes back. Scout only, the email stays in the inbox. */
function SnoozeStepFields({ step, bucket, onChange }: { step: BucketStep; bucket: Bucket; onChange(next: Bucket): void }) {
  const id = `snooze-${step.id}`;
  const rule: SnoozeRule = step.snoozeRule ?? "tomorrow_morning";
  const off = step.enabled === false;
  const [at, setAt] = useState(toLocalInput(step.snoozeAt));
  const ref = useRef<HTMLInputElement>(null);
  useSyncUnlessFocused(ref, toLocalInput(step.snoozeAt), setAt, [step.snoozeAt]);
  const commitAt = (v: string) => { const ms = fromLocalInput(v); if (ms !== step.snoozeAt) onChange(patchStep(bucket, step.id, { snoozeAt: ms })); };
  const past = rule === "at" && !off && !(typeof step.snoozeAt === "number" && step.snoozeAt > Date.now());
  return (
    <div className="rl-step-panel" data-testid={`snooze-fields-${step.id}`}>
      <label className="rl-field" htmlFor={`${id}-rule`}>Snooze until</label>
      <select id={`${id}-rule`} className="rl-select" value={rule} onChange={e => onChange(patchStep(bucket, step.id, { snoozeRule: e.target.value as SnoozeRule }))}>
        {SNOOZE_RULES.map(r => <option key={r} value={r}>{SNOOZE_RULE_LABEL[r]}</option>)}
      </select>
      {rule === "at" && (
        <>
          <label className="rl-field" htmlFor={`${id}-at`}>Date and time</label>
          <Input ref={ref} id={`${id}-at`} type="datetime-local" aria-invalid={past || undefined} value={at} onChange={e => { setAt(e.target.value); commitAt(e.target.value); }} />
          {past && <p className="rl-warn" role="alert" data-testid={`snooze-required-${step.id}`}>{`Step "${step.label}": ${SNOOZE_AT_FUTURE}`}</p>}
        </>
      )}
      <p className="rl-muted" data-testid={`snooze-scout-only-${step.id}`}>{SNOOZE_SCOUT_ONLY}</p>
    </div>
  );
}

/** Send: the text of the reply. Empty means the nearest Draft a reply step above is used. */
function SendStepFields({ step, bucket, onChange }: { step: BucketStep; bucket: Bucket; onChange(next: Bucket): void }) {
  const id = `send-${step.id}`;
  const saved = step.detail ?? "";
  const [text, setText] = useState(saved);
  const ref = useRef<HTMLTextAreaElement>(null);
  useSyncUnlessFocused(ref, saved, setText, [saved]);
  const commit = () => { if (text !== saved) onChange(patchStep(bucket, step.id, { detail: text })); };
  const flush = useAutosave(text, saved, commit);
  const off = step.enabled === false;
  const empty = !text.trim();
  const draftAbove = hasPrecedingDraft(bucket.steps, bucket.steps.findIndex(x => x.id === step.id));
  return (
    <div className="rl-step-panel" data-testid={`send-fields-${step.id}`}>
      <label className="rl-field" htmlFor={`${id}-detail`}>Message text</label>
      <Textarea ref={ref} id={`${id}-detail`} rows={4} maxLength={4000} placeholder="The exact text of the reply to the sender" aria-invalid={(empty && !draftAbove && !off) || undefined} value={text} onChange={e => setText(e.target.value)} onBlur={flush} />
      {empty && draftAbove && <p className="rl-muted" data-testid={`send-uses-draft-${step.id}`}>Uses the text of the Draft a reply step above</p>}
      {empty && !draftAbove && !off && <p className="rl-warn" role="alert" data-testid={`send-required-${step.id}`}>{`Step "${step.label}": ${SEND_TEXT_REQUIRED}`}</p>}
      {!off && <p className="rl-muted" data-testid={`send-waits-${step.id}`}>{SEND_WAITS}. It cannot be undone.</p>}
    </div>
  );
}

/** Forward: the explicit addresses (comma or new line separated) and an optional note above the forwarded mail. */
function ForwardStepFields({ step, bucket, onChange }: { step: BucketStep; bucket: Bucket; onChange(next: Bucket): void }) {
  const id = `forward-${step.id}`;
  const savedTo = (step.recipients ?? []).join(", ");
  const [to, setTo] = useState(savedTo);
  const toRef = useRef<HTMLTextAreaElement>(null);
  useSyncUnlessFocused(toRef, savedTo, setTo, [savedTo]);
  const commitTo = () => { const next = parseRecipients(to); if (next.join(", ") !== savedTo) onChange(patchStep(bucket, step.id, { recipients: next })); };
  const flushTo = useAutosave(to, savedTo, commitTo);
  const savedNote = step.detail ?? "";
  const [note, setNote] = useState(savedNote);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  useSyncUnlessFocused(noteRef, savedNote, setNote, [savedNote]);
  const commitNote = () => { if (note !== savedNote) onChange(patchStep(bucket, step.id, { detail: note })); };
  const flushNote = useAutosave(note, savedNote, commitNote);
  const off = step.enabled === false;
  const problem = off ? undefined : recipientsProblem(parseRecipients(to));
  return (
    <div className="rl-step-panel" data-testid={`forward-fields-${step.id}`}>
      <label className="rl-field" htmlFor={`${id}-to`}>Forward to</label>
      <Textarea ref={toRef} id={`${id}-to`} rows={2} placeholder="name@example.com, other@example.com" aria-invalid={problem ? true : undefined} value={to} onChange={e => setTo(e.target.value)} onBlur={flushTo} />
      {problem && <p className="rl-warn" role="alert" data-testid={`forward-required-${step.id}`}>{`Step "${step.label}": ${problem}`}</p>}
      <label className="rl-field" htmlFor={`${id}-note`}>Note above the forwarded mail (optional)</label>
      <Textarea ref={noteRef} id={`${id}-note`} rows={2} maxLength={4000} value={note} onChange={e => setNote(e.target.value)} onBlur={flushNote} />
      {!off && <p className="rl-muted" data-testid={`forward-waits-${step.id}`}>{FORWARD_WAITS}. It cannot be undone.</p>}
    </div>
  );
}

function StepRow({ step, bucket, pending, unavailable, workspaces, defaultAgentLabel, onChange, pendingNote, onReview }: { step: BucketStep; bucket: Bucket; pending: boolean; unavailable?: string; workspaces: Workspace[]; defaultAgentLabel: string; onChange(next: Bucket): void; pendingNote?: ProposalView; onReview?(): void }) {
  const [open, setOpen] = useState(false);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: step.id, transition: { duration: 200, easing: "ease" } });
  const enabled = isStepEnabled(step);
  const info = useStepInfo(step.kind, step.label);
  const isSkill = step.kind === "use_skill";
  return (
    <li ref={setNodeRef} className="rl-step" data-testid={`step-${step.id}`} data-dragging={isDragging || undefined} style={{ transform: CSS.Transform.toString(transform), transition }}>
      <div className="rl-step-row">
        <button type="button" ref={setActivatorNodeRef} className="rl-grip" aria-label={`Drag ${step.label} to reorder`} {...attributes} {...listeners}><GripVertical size={14} /></button>
        <span className={`rl-step-label${enabled ? "" : " rl-off"}`} tabIndex={0} {...info.triggerProps}>{step.label}</span>
        {info.card}
        {step.tool && <Badge variant="outline">{step.tool}</Badge>}
        {pending && <Badge variant="secondary">Proposed</Badge>}
        {isSkill && (
          <Button size="sm" variant="ghost" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} skill for ${step.label}`} onClick={() => setOpen(o => !o)}>
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}Skill
          </Button>
        )}
        <span className="rl-spacer" />
        <Switch size="sm" checked={enabled} aria-label={`Run ${step.label}`} onCheckedChange={on => onChange(toggleStep(bucket, step.id, on))} />
        <Button size="icon-sm" variant="ghost" aria-label={`Remove ${step.label}`} onClick={() => onChange(removeStep(bucket, step.id))}><X size={14} /></Button>
      </div>
      {unavailable && <p className="rl-warn" role="alert" data-testid={`step-unavailable-${step.id}`}>{unavailable}. This step will be reported as unsupported when the bucket runs.</p>}
      {(step.kind === "label" || step.kind === "draft_reply") && <DetailStepFields step={step} bucket={bucket} onChange={onChange} kind={step.kind} />}
      {step.kind === "update_note" && <NoteStepFields step={step} bucket={bucket} workspaces={workspaces} onChange={onChange} pendingNote={pendingNote} onReview={onReview} />}
      {step.kind === "feed" && <FeedStepFields step={step} bucket={bucket} onChange={onChange} />}
      {step.kind === "snooze" && <SnoozeStepFields step={step} bucket={bucket} onChange={onChange} />}
      {step.kind === "send" && <SendStepFields step={step} bucket={bucket} onChange={onChange} />}
      {step.kind === "forward" && <ForwardStepFields step={step} bucket={bucket} onChange={onChange} />}
      {isSkill && open && (
        <div className="rl-step-panel">
          <ModelListField models={normalizeStepModels(step.models) ?? []} defaultLabel={defaultAgentLabel} onChange={next => onChange(patchStep(bucket, step.id, { models: next.length ? next : undefined }))} />
          <SkillStepPanel bucketId={bucket.id} skillName={step.skillName} onSkillNameChange={n => onChange(patchStep(bucket, step.id, { skillName: n }))} />
        </div>
      )}
    </li>
  );
}

export interface AddMenuOption { key: string; label: string; hint?: string; description?: string; /** Greyed out and not selectable; the text says why. */ disabledReason?: string; onSelect(): void }

/** One compact "+" button that opens a menu of what can still be added. The menu is portaled, so the drawer's scroll area never clips it. */
function AddMenu({ label, options }: { label: string; options: AddMenuOption[] }) {
  if (options.length === 0) return null;
  return (
    <div className="rl-add" data-testid={`add-${label.toLowerCase().replace(/\s+/g, "-")}`}>
      <DropdownMenu>
        <TooltipProvider delayDuration={300}>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button type="button" size="icon-sm" variant="outline" aria-label={label}><Plus size={14} aria-hidden /></Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom">{label}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
        <DropdownMenuContent align="start" className="rl-add-menu" aria-label={label}>
          {options.map(o => (
            <DropdownMenuItem key={o.key} className="rl-add-item" title={o.disabledReason ?? o.description} disabled={!!o.disabledReason} onSelect={o.onSelect}>
              {o.label}{o.hint && <>{" "}<span className="rl-muted rl-origin">· {o.hint}</span></>}{o.disabledReason && <>{" "}<span className="rl-muted rl-origin">· {o.disabledReason}</span></>}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** Inbox chips shown under the title before the rest collapse into "+N more". */
export function RulesBucketEditor({ state, bucket, auto, proposals, onChange, onApprove, onDismiss, onDelete, onRunFinished, onReviewProposals, onOpenSources, onOpenScoutModel, accounts = [], labelledFields, onNameError, onStepErrors, sampleData, examplesTabs }: RulesBucketEditorProps) {
  const pending = isPendingSuggestion(bucket);
  const modelPicker = useContext(ScoutModelPickerContext);
  const activationAccount = auto?.buckets[bucket.id]?.account ?? undefined;
  const defaultAgent = modelPicker.accounts.find(a => a.id === activationAccount) ?? modelPicker.accounts[0];
  const defaultAgentLabel = defaultAgent ? agentDisplayName(defaultAgent) : "activation account";
  const [logTick, setLogTick] = useState(0);
  const sources = state.items.sources;
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(bucket.name);
  const [desc, setDesc] = useState(bucket.description ?? "");
  const descRef = useRef<HTMLTextAreaElement>(null);
  useSyncUnlessFocused(nameRef, bucket.name, setName, [bucket.id, bucket.name]);
  useSyncUnlessFocused(descRef, bucket.description ?? "", setDesc, [bucket.id, bucket.description]);
  const [nameError, setNameError] = useState<string>();
  const fieldId = useId();
  const setNameInvalid = (m: string | undefined) => { setNameError(m); onNameError?.(m); };
  // An empty name is never saved: the field keeps what was typed and says why, so Save cannot silently drop it.
  const commitName = () => { const n = name.trim(); if (!n) setNameInvalid(NAME_REQUIRED); else { setNameInvalid(undefined); if (n !== bucket.name) onChange({ ...bucket, name: n }); } };
  const commitDesc = () => { if (desc !== (bucket.description ?? "")) onChange({ ...bucket, description: desc }); };
  const flushName = useAutosave(name.trim() ? name : bucket.name, bucket.name, commitName);
  const flushDesc = useAutosave(desc, bucket.description ?? "", commitDesc);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const dragEnd = (e: DragEndEvent) => {
    try { const next = reorderByIds(bucket, String(e.active.id), e.over ? String(e.over.id) : undefined); if (next) onChange(next); }
    catch (err) { console.error("scout-rules.reorder_failed", { bucketId: bucket.id, message: err instanceof Error ? err.message : String(err) }); throw err; }
  };
  const addable = [...SUPPORTED_STEPS] as StepKind[];
  const { inboxes: bucketSources, removed: removedInboxes } = bucketInboxes(bucket.sourceIds, sources);
  const stepProblems = stepConfigProblems(bucket).map(p => p.message);
  const problemsKey = stepProblems.join("\n");
  const reportStepErrors = useRef(onStepErrors);
  reportStepErrors.current = onStepErrors;
  useEffect(() => { reportStepErrors.current?.(problemsKey ? problemsKey.split("\n") : []); }, [problemsKey]);
  const [tab, setTabState] = useState<MainTab>(() => tabMemory.get(bucket.id) ?? "activity");
  const setTab = (t: string) => { const next: MainTab = t === "sample" ? "sample" : "activity"; tabMemory.set(bucket.id, next); setTabState(next); };
  const [drawerTab, setDrawerTab] = useState<"examples" | "activity">("examples");
  const rules = bucket.conditions.rules;
  const logProps = { bucketId: bucket.id, bucket, items: state.items.items, refreshKey: logTick, onUndone: () => { setLogTick(t => t + 1); void onRunFinished?.(); } };
  const inboxNames = [...bucketSources.map(s => sourceDisplayName(s)), ...(removedInboxes ? [removedInboxesText(removedInboxes)] : [])];

  return (
    <div className="rl-editor" data-testid="rules-editor">
      <div className="rl-grid">
        <div className="rl-main">
          <header className="rl-ed-head">
            {labelledFields && <label className="rl-field" htmlFor={`${fieldId}-name`}>Name</label>}
            <Input ref={nameRef} id={`${fieldId}-name`} className="rl-name" aria-label="Bucket name" aria-invalid={nameError ? true : undefined} aria-describedby={nameError ? `${fieldId}-name-err` : undefined} value={name} onChange={e => { setName(e.target.value); if (nameError && e.target.value.trim()) setNameInvalid(undefined); }} onBlur={() => { if (!name.trim()) commitName(); else flushName(); }}
              onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
            <div className="rl-ed-inboxes" data-testid="bucket-header-inboxes" aria-label="Inbox of this bucket">
              {bucketSources.length + removedInboxes === 0 ? <span className="ibf-chip rl-ed-noinbox">No inbox chosen</span> : <>
                {bucketSources.slice(0, 1).map(x => <span key={x.id} className="ibf-chip" title={`Inbox: ${inboxShortName(x)}`}>{inboxShortName(x)}</span>)}
                {removedInboxes > 0 && <span className="ibf-chip rl-ed-noinbox" data-testid="header-inboxes-removed">{removedInboxesText(removedInboxes)}</span>}
              </>}
            </div>
            {nameError && <p id={`${fieldId}-name-err`} className="rl-warn" role="alert" data-testid="name-required">{nameError}</p>}
            {labelledFields && <label className="rl-field" htmlFor={`${fieldId}-desc`}>Description</label>}
            <Textarea ref={descRef} id={`${fieldId}-desc`} rows={1} className="rl-desc" aria-label="Description" placeholder="Short description" value={desc} onChange={e => setDesc(e.target.value)} onBlur={flushDesc}
              onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
          </header>

          {pending && bucket.suggestion && (
            <section className="rl-banner" role="region" aria-label="Suggested bucket" data-testid="suggestion-banner">
              <div className="rl-banner-text"><Badge variant="secondary">Suggested</Badge><p>{bucket.suggestion.summary}</p></div>
              <div className="rl-banner-actions">
                <Button size="sm" onClick={onApprove}>Approve bucket</Button>
                <Button size="sm" variant="outline" onClick={() => nameRef.current?.focus()}>Edit first</Button>
                <Button size="sm" variant="ghost" onClick={onDismiss}>Dismiss</Button>
              </div>
            </section>
          )}

          <section className="rl-section" aria-label="When" data-testid="when-section">
            <h3 className="rl-section-h">When</h3>
            <p className="rl-muted" data-testid="when-summary">{inboxNames.length === 0 ? "A new item arrives. Pick its inbox under Inbox." : `A new item arrives in ${inboxNames.join(", ")}.`}</p>
            {(bucket.whenText || rules.length > 0) && (
              <div className="rl-when-rules" data-testid="when-conditions">
                {bucket.whenText && <p className="rl-muted">{bucket.whenText}</p>}
                {rules.length > 0 && (
                  <>
                    <p className="rl-muted">Only when {bucket.conditions.match === "any" ? "any" : "all"} of these hold:</p>
                    <ul className="rl-conditions">{rules.map(r => <li key={r.id}>{r.field.replace("_", " ")} {r.op.replace(/_/g, " ")} <strong>{r.value}</strong></li>)}</ul>
                  </>
                )}
              </div>
            )}
            <div className="rl-when-option">
              <Switch id={`${fieldId}-only-after-read`} size="sm" data-testid="only-after-read" checked={!!bucket.onlyAfterRead} onCheckedChange={on => onChange({ ...bucket, onlyAfterRead: on })} />
              <div className="rl-when-option-text">
                <label htmlFor={`${fieldId}-only-after-read`} className="rl-when-option-label">Only after marked as read</label>
                <p className="rl-muted">Mail-changing steps and the feed wait until you've read the message. Notifications still arrive right away.</p>
              </div>
            </div>
          </section>
          <section className="rl-section" aria-label="Then do">
            <h3 className="rl-section-h">Then do</h3>
            <p className="rl-muted">Runs top to bottom. Drag to reorder.</p>
            {bucket.steps.length === 0 && <p className="rl-muted">No steps yet.</p>}
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={dragEnd}>
              <SortableContext items={bucket.steps.map(s => s.id)} strategy={verticalListSortingStrategy}>
                <ol className="rl-steps">{bucket.steps.map(s => <StepRow key={s.id} step={s} bucket={bucket} pending={pending} unavailable={isStepEnabled(s) ? stepUnavailable(s.kind, bucketSources) : undefined} workspaces={state.items.workspaces} defaultAgentLabel={defaultAgentLabel} onChange={onChange} onReview={onReviewProposals}
                  pendingNote={s.kind === "update_note" ? proposals?.find(p => p.state === "pending" && p.bucket_id === bucket.id && isNoteProposal(p) && noteProposalContent(p).stepId === s.id) : undefined} />)}</ol>
              </SortableContext>
            </DndContext>
            <AddMenu label="Add step" options={addable.map(k => ({ key: k, label: stepLabelFor(k), hint: k === "send" || k === "forward" ? "always waits for your OK" : undefined, description: STEP_INFO[k].what, disabledReason: stepUnavailable(k, bucketSources), onSelect: () => onChange({ ...bucket, steps: [...bucket.steps, makeStep(k)] }) }))} />
          </section>
          <RunNow bucket={bucket} items={state.items.items} sources={sources} auto={auto} onReviewProposals={onReviewProposals} disabledReason={pending ? "Approve this suggestion to run it." : undefined} onFinished={async () => { setLogTick(t => t + 1); await onRunFinished?.(); }} />
        </div>

        <aside className="rl-side" aria-label="Bucket settings" data-testid="bucket-side">
          <section className="rl-card" aria-label="Status" data-testid="status-card">
            <h3 className="rl-section-h">Status</h3>
            <ActivationStrip bucket={bucket} sources={sources} auto={auto} sample={state.sample} items={state.items.items} disabled={pending} disabledReason="Approve this suggestion to choose how it runs." onOpenScoutModel={onOpenScoutModel} />
            {bucket.steps.some(s => s.kind === "use_skill") && <p className="rl-muted" data-testid="skill-safeguard-status">{SKILL_SAFEGUARD}</p>}
          </section>
          <BucketInboxes bucket={bucket} sources={sources} workspaces={state.items.workspaces} accounts={accounts} onChange={onChange} onOpenSources={onOpenSources} />
          {activationAccount && (
            <section className="rl-card" aria-label="Agent" data-testid="agent-card">
              <h3 className="rl-section-h">Agent</h3>
              <p className="rl-muted">Runs as {defaultAgentLabel}. Skill steps can pick their own models.</p>
            </section>
          )}
          {onDelete && <DangerZone bucket={bucket} onDelete={onDelete} />}
        </aside>
      </div>

      {sampleData ? (
        <section className="rl-tabs-section" aria-label="Activity and sample data" data-testid="bucket-tabs">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList variant="line" className="rl-tabs-list" aria-label="Bucket details">
              <TabsTrigger value="activity">Activity</TabsTrigger>
              <TabsTrigger value="sample">Sample data</TabsTrigger>
            </TabsList>
            <TabsContent value="activity" className="rl-tab-panel"><RunLog {...logProps} hideHeading /></TabsContent>
            <TabsContent value="sample" className="rl-tab-panel">
              <ExamplesColumn roomy bucket={bucket} items={sampleData.items} allItems={state.items.items} sources={sources} onChange={onChange} onOpenItem={sampleData.onOpenItem} onSync={sampleData.onSync} syncing={sampleData.syncing} />
            </TabsContent>
          </Tabs>
        </section>
      ) : examplesTabs ? (
        <section className="rl-tabs-section" aria-label="Examples and activity" data-testid="bucket-tabs">
          <Tabs value={drawerTab} onValueChange={t => setDrawerTab(t === "activity" ? "activity" : "examples")}>
            <TabsList variant="line" className="rl-tabs-list" aria-label="Bucket details">
              <TabsTrigger value="examples">Examples</TabsTrigger>
              <TabsTrigger value="activity">Activity</TabsTrigger>
            </TabsList>
            <TabsContent value="examples" className="rl-tab-panel" data-testid="examples-panel">
              <ExamplesColumn bucket={bucket} items={examplesTabs.items} allItems={state.items.items} onChange={onChange} onOpenItem={examplesTabs.onOpenItem} />
            </TabsContent>
            <TabsContent value="activity" className="rl-tab-panel"><RunLog {...logProps} hideHeading /></TabsContent>
          </Tabs>
        </section>
      ) : <RunLog {...logProps} />}
    </div>
  );
}

function DangerZone({ bucket, onDelete }: { bucket: Bucket; onDelete(bucket: Bucket): Promise<string | undefined> }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async () => {
    setBusy(true); setError(undefined);
    try {
      const err = await onDelete(bucket);
      if (err) setError(err);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return (
    <section className="rl-danger" aria-label="Danger zone" data-testid="danger-zone">
      <h3 className="rl-section-h">Danger zone</h3>
      <p className="rl-muted">Delete this bucket. Its pending proposals are dropped; past runs stay in your mail and can still be undone from the email.</p>
      {!confirming ? (
        <div><Button size="sm" variant="destructive" onClick={() => { setError(undefined); setConfirming(true); }}>Delete bucket</Button></div>
      ) : (
        <div className="rl-danger-confirm" role="group" aria-label="Confirm delete">
          <span>Delete {bucket.name}? This can&apos;t be undone.</span>
          <Button size="sm" variant="destructive" disabled={busy} onClick={() => void run()}>Delete</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setConfirming(false); setError(undefined); }}>Cancel</Button>
        </div>
      )}
      {error && <p className="rl-warn" role="alert">{error}</p>}
    </section>
  );
}
