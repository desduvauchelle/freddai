import { Check, ChevronDown, Circle, Minus, Paperclip, Pause, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { Attachment, Bucket, Item, Message, Person, RunStep, Source } from "../types";
import { MailThread } from "../mail/MailThread";
import { dateTimeText, rangeText, whenText } from "./header";
import { OpenAutomationThread, ProposalStepLog, ProposalTargets } from "../proposals/ProposalParts";
import { userExcluded } from "../model";
import type { ProposalView } from "../proposals/proposals-model";
import { decodeHtmlEntities } from "../html-entities";

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map(p => p[0]!.toUpperCase()).join("") || "?";

export function Avatar({ person, size = 28 }: { person: Person; size?: number }) {
  const hue = person.avatarHue ?? [...person.name].reduce((n, c) => n + c.charCodeAt(0), 0) % 360;
  return <span className="sit-avatar" aria-hidden="true" style={{ width: size, height: size, background: `hsl(${hue} 55% 45%)`, fontSize: size * 0.4 }}>{initials(person.name)}</span>;
}

function Chips({ files }: { files?: Attachment[] }) {
  if (!files?.length) return null;
  return <div className="sit-chips">{files.map(f => <span key={f.name} className="sit-chip"><Paperclip size={11} aria-hidden="true" />{f.name}{f.size && <em>{f.size}</em>}</span>)}</div>;
}

function MessageCard({ m, now }: { m: Message; now: number }) {
  return (
    <article className="sit-msg">
      <header><Avatar person={m.from} /><div><b>{m.from.name}</b><span className="sit-muted">{now - m.at >= 0 && now - m.at < 86_400_000 ? `${dateTimeText(m.at)} · ${whenText(m.at, now)}` : dateTimeText(m.at)}</span></div></header>
      <p className="sit-muted sit-to">to {m.to?.length ? m.to.join(", ") : "you"}{m.cc?.length ? ` · cc ${m.cc.join(", ")}` : ""}</p>
      <p className="sit-body">{decodeHtmlEntities(m.body)}</p>
      <Chips files={m.attachments} />
    </article>
  );
}

function Block({ title, children, open = true, label }: { title: string; children: ReactNode; open?: boolean; label?: string }) {
  return (
    <details className="sit-block" open={open} aria-label={label ?? title}>
      <summary><ChevronDown size={14} aria-hidden="true" />{title}</summary>
      <div className="sit-block-body">{children}</div>
    </details>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="sit-sec" aria-label={title}><h4>{title}</h4>{children}</section>;
}

const List = ({ items }: { items?: string[] }) => (items?.length ? <ul className="sit-list">{items.map(i => <li key={i}>{i}</li>)}</ul> : null);

const StepIcon = ({ status }: { status: RunStep["status"] }) => {
  if (status === "done") return <span className="sit-step-icon sit-ok" aria-label="done"><Check size={12} /></span>;
  if (status === "paused") return <span className="sit-step-icon sit-paused" aria-label="paused"><Pause size={11} /></span>;
  if (status === "failed") return <span className="sit-step-icon sit-failed" aria-label="failed"><X size={12} /></span>;
  if (status === "skipped") return <span className="sit-step-icon" aria-label="skipped"><Minus size={12} /></span>;
  return <span className="sit-step-icon" aria-label="pending"><Circle size={10} /></span>;
};

const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });

function Gathered({ item }: { item: Item }) {
  if (!item.context?.length && !item.readFrom?.length) return null;
  return (
    <Block title="Context I gathered">
      {item.context && <ul className="sit-list">{item.context.map(c => <li key={c.source + c.text}><b>{c.source}</b> {c.text}</li>)}</ul>}
      {item.readFrom?.length ? <p className="sit-muted">Read: {item.readFrom.join(", ")}</p> : null}
    </Block>
  );
}

function Did({ item, bucket, onOpenBucket, onOpenThread, proposal }: { item: Item; bucket?: Bucket; onOpenBucket?: (bucketId: string) => void; onOpenThread?: (threadId: string) => void; proposal?: ProposalView }) {
  const run = item.run;
  if (!bucket && !run && !item.reasoning && !proposal) return null;
  const done = run?.steps.filter(s => s.status === "done").length ?? 0;
  return (
    <Block title="What Scout did">
      {bucket && (
        <div className="sit-bucket" aria-label="Bucket">
          <div className="sit-bucket-name"><span className="sit-code">{bucket.code}</span>{onOpenBucket ? <button type="button" className="sit-link sit-link-b" onClick={() => onOpenBucket(bucket.id)}>{bucket.name}</button> : <b>{bucket.name}</b>}{run && <span className="sit-muted">{done} of {run.steps.length} steps done</span>}</div>
          {bucket.whenText && <p><span className="sit-k">WHEN</span> {bucket.whenText}</p>}
          {bucket.doText && <p><span className="sit-k">DO</span> {bucket.doText}</p>}
          {bucket.stopIf.length > 0 && <p><span className="sit-k">STOP FOR ME IF</span> {bucket.stopIf.join("; ")}</p>}
        </div>
      )}
      {run && (
        <ol className="sit-steps" aria-label="Step log">
          {run.steps.map(s => (
            <li key={s.order} className={`sit-step sit-step-${s.status}`}>
              <StepIcon status={s.status} />
              <span className="sit-step-text">{s.label}{s.output && <em className="sit-muted"> · {s.output}</em>}</span>
              {s.tool && <span className="sit-chip sit-tool">{s.tool}</span>}
              {s.at && <time className="sit-muted">{clock.format(s.at)}</time>}
            </li>
          ))}
          {run.after && <li className="sit-step sit-step-pending"><StepIcon status="pending" /><span className="sit-step-text"><b>After you approve:</b> {run.after}</span></li>}
        </ol>
      )}
      {proposal && <div className="sit-host-log"><span className="sit-k">HOST STEP LOG</span><ProposalStepLog proposal={proposal} onOpenThread={onOpenThread} /></div>}
      {item.reasoning && (
        <div className="sit-reason"><span className="sit-k">HOW I REASONED</span>
          {item.reasoning.considered.map(c => <p key={c}>{c}</p>)}
          <p>{item.reasoning.chose}</p>
          <p className="sit-muted">Confidence {Math.round(item.reasoning.confidence * 100)}%.{item.reasoning.note ? ` ${item.reasoning.note}` : ""}</p>
          {item.classifier?.basis === "snippet" && <p className="sit-muted">{SNIPPET_NOTE}</p>}
        </div>
      )}
    </Block>
  );
}

const SNIPPET_NOTE = "Judged from the preview only; the full email could not be loaded";

/** Low-confidence classifier result for an email with no owner: the closest buckets and why it stayed unsorted. */
export function ClosestBuckets({ item, buckets }: { item: Item; buckets?: Bucket[] }) {
  const top = item.classifier?.top;
  if (item.ownerBucketId || !top?.length) return null;
  const removed = new Set((buckets ?? []).filter(b => userExcluded(b, item.id)).map(b => b.id));
  const rows = top.filter(t => t.bucketId && !removed.has(t.bucketId) && Math.round(t.p * 100) >= 1).slice(0, 3);
  return (
    <div className="sit-reason" aria-label="Closest buckets"><span className="sit-k">CLOSEST BUCKETS</span>
      {rows.map(t => <p key={t.bucketId}>{t.name} {Math.round(t.p * 100)}%</p>)}
      <p className="sit-muted">{top[0]!.bucketId === null ? "No bucket fits" : "Not confident enough to sort it"}</p>
      {item.classifier?.basis === "snippet" && <p className="sit-muted">{SNIPPET_NOTE}</p>}
    </div>
  );
}

function DraftBlock({ item, onDraftChange, proposal, onOpenThread }: { item: Item; onDraftChange: (id: string, body: string) => void; proposal?: ProposalView; onOpenThread?: (threadId: string) => void }) {
  const draft = item.draft;
  const [body, setBody] = useState(draft?.body ?? "");
  // The chat can rewrite the draft; follow it unless the textarea has focus.
  useEffect(() => { setBody(draft?.body ?? ""); }, [draft?.body]);
  if (!draft) return null;
  const waiting = draft.status === "waiting";
  return (
    <section className="sit-draft" aria-label="Draft">
      <header><h4>Draft</h4><span className={`sit-status${waiting ? " sit-status-wait" : ""}`}>{waiting ? "Waits for your OK" : draft.status[0]!.toUpperCase() + draft.status.slice(1)}</span><OpenAutomationThread proposal={proposal} onOpenThread={onOpenThread} /></header>
      <dl className="sit-kv">
        <dt>From</dt><dd>{draft.from}</dd>
        <dt>To</dt><dd>{draft.to.join(", ")}</dd>
        {draft.cc?.length ? <><dt>Cc</dt><dd>{draft.cc.join(", ")}</dd></> : null}
        {draft.subject && <><dt>Subject</dt><dd>{draft.subject}</dd></>}
      </dl>
      <textarea aria-label="Draft body" className="sit-draft-body" value={body} onChange={e => setBody(e.target.value)} onBlur={() => { if (body !== draft.body) onDraftChange(item.id, body); }} />
      <Chips files={draft.attachments} />
    </section>
  );
}

function Attendees({ list }: { list: (Person & { rsvp?: string })[] }) {
  return (
    <ul className="sit-people">
      {list.map(a => <li key={a.name}><Avatar person={a} size={22} /><span>{a.name}</span>{"rsvp" in a && a.rsvp && <span className={`sit-rsvp sit-rsvp-${a.rsvp}`}>{a.rsvp === "none" ? "No reply" : a.rsvp}</span>}</li>)}
    </ul>
  );
}

function Original({ item, now, source, replyRequest, onMailLabels }: { item: Item; now: number; source?: Source; replyRequest?: number; onMailLabels?: (labels: string[]) => void }) {
  const d = item.data;
  switch (d.kind) {
    case "email":
      if (item.type === "email" && source?.serviceId) {
        return <section className="sit-sec"><MailThread account={source.account} threadId={item.externalThreadId} messageId={item.externalId} itemId={item.id} replyRequest={replyRequest} hideSubject={!!onMailLabels} onLabels={onMailLabels} /></section>;
      }
      if (!d.thread.length) return null;
      return <Section title={`Thread · ${d.thread.length} ${d.thread.length === 1 ? "message" : "messages"}`}>{[...d.thread].sort((a, b) => a.at - b.at).map(m => <MessageCard key={m.id} m={m} now={now} />)}{item.type === "email" && <p className="sit-muted">Full thread is available for mailboxes connected through a service.</p>}</Section>;
    case "slack":
      return (
        <Section title="Message">
          <p className="sit-muted">{d.workspace} · {d.channel}</p>
          <article className="sit-msg"><header><Avatar person={d.sender} /><div><b>{d.sender.name}</b><span className="sit-muted">{dateTimeText(d.at)}</span></div></header><p className="sit-body">{d.text}</p></article>
          {d.replies.length > 0 && <><h5>{d.replies.length} {d.replies.length === 1 ? "reply" : "replies"}</h5>{d.replies.map(m => <MessageCard key={m.id} m={m} now={now} />)}</>}
        </Section>
      );
    case "event":
      return (
        <>
          <Section title="Invite">
            <p className="sit-body">{rangeText(d.start, d.end)}</p>
            {d.description && <p className="sit-body">{d.description}</p>}
            {d.agenda?.length ? <><h5>Agenda</h5><ol className="sit-list">{d.agenda.map(a => <li key={a}>{a}</li>)}</ol></> : null}
          </Section>
          <Section title="Attendees"><Attendees list={d.attendees} /></Section>
          {d.conflicts?.length ? <Section title="Conflicts with your day"><List items={d.conflicts} /></Section> : null}
        </>
      );
    case "meeting":
      return (
        <>
          {d.summary && <Section title="Summary"><p className="sit-body">{d.summary}</p></Section>}
          {d.actionItems?.length ? <Section title="Action items"><List items={d.actionItems} /></Section> : null}
          {d.transcript && <Block title="Transcript" open={false}><p className="sit-body sit-pre">{d.transcript}</p></Block>}
        </>
      );
    case "todo":
      return (
        <Section title="To-do">
          {d.description && <p className="sit-body">{d.description}</p>}
          {d.checklist?.length ? <ul className="sit-checklist">{d.checklist.map(c => <li key={c.text} className={c.done ? "sit-done" : ""}><span className="sit-box">{c.done && <Check size={11} />}</span>{c.text}</li>)}</ul> : null}
          <p className="sit-muted">From {d.origin}</p>
        </Section>
      );
    case "code":
      return (
        <>
          {d.report && <Section title="Report"><p className="sit-body">{d.report}</p></Section>}
          {d.reproSteps?.length ? <Section title="Repro steps"><ol className="sit-list">{d.reproSteps.map(s => <li key={s}>{s}</li>)}</ol></Section> : null}
          {d.diffSummary && <Section title="Diff summary"><p className="sit-body">{d.diffSummary}</p></Section>}
          {(d.ticket || d.customersAffected != null) && <Section title="Ticket and customers"><p className="sit-body">{[d.ticket && `Ticket ${d.ticket}`, d.customersAffected != null && `${d.customersAffected} customers affected`].filter(Boolean).join(" · ")}</p></Section>}
        </>
      );
    case "note":
      return <Section title="Note"><p className="sit-body sit-pre">{d.body}</p></Section>;
    case "contact":
      return <Section title="Contact"><dl className="sit-kv">{d.company && <><dt>Company</dt><dd>{d.company}</dd></>}{d.email && <><dt>Email</dt><dd>{d.email}</dd></>}{d.crmStage && <><dt>CRM stage</dt><dd>{d.crmStage}</dd></>}</dl></Section>;
    case "notification":
      return <Section title="Notification"><p className="sit-muted">{d.app}</p>{d.body && <p className="sit-body">{d.body}</p>}{d.url && <p className="sit-muted">{d.url}</p>}</Section>;
  }
}

/** Left column body for every item type: the full original, then gathered context, what Freddai did and the draft. */
export function ItemLeft({ item, bucket, now, onDraftChange, onOpenBucket, onOpenThread, proposal, source, replyRequest, onMailLabels, buckets }: { item: Item; bucket?: Bucket; /** All buckets: a bucket the user removed this email from is not offered as a closest-bucket hint. */ buckets?: Bucket[]; now: number; onDraftChange: (id: string, body: string) => void; onOpenBucket?: (bucketId: string) => void; onOpenThread?: (threadId: string) => void; proposal?: ProposalView; /** Source the item came from; a `serviceId` switches the email view to the live thread. */ source?: Source; /** Bump to open the reply composer (header Reply button). */ replyRequest?: number; /** Email only: the panel header shows the subject, so the thread view hides its own and reports label chips here. */ onMailLabels?: (labels: string[]) => void }) {
  return (
    <div className="sit-left-body">
      <Original item={item} now={now} source={source} replyRequest={replyRequest} onMailLabels={onMailLabels} />
      <Gathered item={item} />
      <Did item={item} bucket={bucket} onOpenBucket={onOpenBucket} onOpenThread={onOpenThread} proposal={proposal} />
      <ClosestBuckets item={item} buckets={buckets} />
      {proposal && <ProposalTargets proposal={proposal} />}
      <DraftBlock item={item} onDraftChange={onDraftChange} proposal={proposal} onOpenThread={onOpenThread} />
    </div>
  );
}
