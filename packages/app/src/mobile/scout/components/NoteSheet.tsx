import { useEffect, useRef, useState } from 'react';
import { CompanionSheet } from '../../CompanionSheet';
import type { CompanionClient } from '../../companion';
import type { Note } from '../../../desktop/scout/types';
import { isNoteUnread } from '../../../desktop/scout/notes/notes-api';
import { MessageMarkdown } from '../../../conversation/MessageMarkdown';
import { markNoteRead } from '../scout-client';
import { errorMessage } from '../types';
import { dateTimeLabel } from './scout-format';

/** One Scout note, read-only, with the markdown rendered like the transcript. Opening it marks it read on the Mac; history, restore and chat stay on the Mac. */
export function NoteSheet({ client, note, onRead, onClose }: { client: CompanionClient; note: Note; onRead: (n: Note) => void; onClose: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const marked = useRef<string | undefined>(undefined);
  const readRef = useRef(onRead); readRef.current = onRead;
  useEffect(() => {
    if (!isNoteUnread(note) || marked.current === note.id) return;
    marked.current = note.id;
    markNoteRead(client, note.id).then(n => readRef.current(n), e => setError(`Could not mark the note read: ${errorMessage(e)}`));
  }, [client, note]);
  return <CompanionSheet open onOpenChange={o => { if (!o) onClose(); }} className="scout-sheet" titleClassName="scout-sheet-title" title={note.title} description={`Updated ${dateTimeLabel(note.updatedAt)}`}>
    <div className="scout-sheet-body">
      {error && <p role="alert" className="scout-error">{error}</p>}
      {note.markdown.trim() ? <MessageMarkdown text={note.markdown} /> : <p className="scout-muted">This note is empty.</p>}
      <p className="scout-muted">History and chat for notes are on your Mac.</p>
    </div>
  </CompanionSheet>;
}
