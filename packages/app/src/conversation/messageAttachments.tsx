import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { Paperclip } from 'lucide-react';
import type { Attachment } from '../desktop/types';

/** Renders one attachment as an inline image (the Mac supplies a previewing thumbnail; the default is a plain name chip). */
export type AttachmentImageRenderer = (file: Attachment, alt: string, compact: boolean) => ReactNode;
type MessageAttachments = { messageId: string; attachments: readonly Attachment[]; render?: AttachmentImageRenderer };

/** The message being rendered, so `![alt](attachment:<name>)` resolves against that message's own attachments. */
const MessageAttachmentsContext = createContext<MessageAttachments>({ messageId: '', attachments: [] });

export function MessageAttachmentsProvider({ messageId, attachments, render, children }: { messageId: string; attachments?: readonly Attachment[]; render?: AttachmentImageRenderer; children: ReactNode }) {
  const value = useMemo(() => ({ messageId, attachments: attachments ?? [], render }), [messageId, attachments, render]);
  return <MessageAttachmentsContext.Provider value={value}>{children}</MessageAttachmentsContext.Provider>;
}

/** Matches `![alt](attachment:name)`; the name has no whitespace or closing parenthesis. */
export const ATTACHMENT_REF = /!\[([^\]]*)\]\(attachment:([^)\s]+)\)/g;
export const isAttachmentUrl = (url: string) => /^attachment:/i.test(url);
export const attachmentRefName = (url: string) => url.replace(/^attachment:/i, '');

export function findAttachment(name: string, attachments: readonly Attachment[]) {
  const exact = attachments.find(file => file.name === name);
  if (exact) return exact;
  try { const decoded = decodeURIComponent(name); return attachments.find(file => file.name === decoded); } catch { return undefined; }
}

/** A reference to one of this message's attachments: the image when it exists, a visible warning (and a console.warn) when it does not. */
export function AttachmentReference({ name, alt, compact = false }: { name: string; alt: string; compact?: boolean }) {
  const { messageId, attachments, render } = useContext(MessageAttachmentsContext);
  const file = findAttachment(name, attachments);
  useEffect(() => {
    if (!file) console.warn('[attachment-ref] missing attachment', { messageId, name, available: attachments.map(a => a.name) });
  }, [file, messageId, name, attachments]);
  if (!file) return <span role="alert" className="attachment-missing">Missing attachment: {name}</span>;
  if (render) return <>{render(file, alt, compact)}</>;
  return <span className="attachment-chip"><Paperclip size={12} aria-hidden="true" /><span>{alt || file.name}</span></span>;
}

/** Plain-text view of a message: attachment references become inline thumbnails instead of raw markdown. */
export function renderWithAttachments(text: string): ReactNode {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(ATTACHMENT_REF)) {
    const start = m.index ?? 0;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(<AttachmentReference key={start} name={m[2]} alt={m[1]} compact />);
    last = start + m[0].length;
  }
  if (!parts.length) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}
