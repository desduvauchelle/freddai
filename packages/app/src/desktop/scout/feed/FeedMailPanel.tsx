import { X } from "lucide-react";
import { MailThread } from "../mail/MailThread";
import type { FeedEntry } from "./feed-model";
import "../item/item.css";

/** The email behind a Feed post whose inbox item no longer exists (it was archived): the raw thread, read straight from Gmail. */
export function FeedMailPanel({ entry, onClose }: { entry: FeedEntry; onClose: () => void }) {
  return (
    <div className="sit-overlay" data-testid="feed-mail-overlay">
      <div className="sit-backdrop" aria-hidden="true" onClick={onClose} />
      <div className="sit-panel" role="dialog" aria-label="Email" style={{ minWidth: "min(100%, 520px)" }}>
        <div className="sit-topbar">
          <span className="sit-muted">{entry.bucketName}</span>
          <span className="sit-grow" />
          <button type="button" className="sit-icon-btn" aria-label="Close email" onClick={onClose}><X size={16} aria-hidden="true" /></button>
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "12px 16px" }}>
          <MailThread account={entry.account} threadId={entry.threadId} messageId={entry.messageId} itemId={entry.itemId} />
        </div>
      </div>
    </div>
  );
}
