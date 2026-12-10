import { useLayoutEffect, useRef, useState } from 'react';
import { MessageMarkdown } from '../conversation/MessageMarkdown';
import { PathActions } from '../conversation/GeneratedFile';
import { useMarkdownFile } from './useMarkdownFile';
import './markdown-panel.css';

const STATUS = { saved: 'Saved', saving: 'Saving…', dirty: 'Unsaved changes' } as const;
const baseName = (href: string) => decodeURI(href.replace(/[?#].*$/, '')).split('/').filter(Boolean).pop() ?? href;

/** Side-panel body for a local Markdown file: rendered preview or a plain textarea, kept live against the disk. */
export function MarkdownPanel({ threadId, href, onClose }: { threadId: string; href: string; onClose: () => void }) {
  const file = useMarkdownFile(threadId, href, true);
  const [mode, setMode] = useState<'preview' | 'edit'>('preview');
  const area = useRef<HTMLTextAreaElement>(null);
  const caret = useRef(0);
  // Disk replacements swap the whole value; put the caret back where it was.
  useLayoutEffect(() => {
    const el = area.current;
    if (el && document.activeElement === el) el.setSelectionRange(Math.min(caret.current, el.value.length), Math.min(caret.current, el.value.length));
  }, [file.revision]);
  const choose = (next: 'preview' | 'edit') => { if (next !== mode) { void file.flush(); setMode(next); } };
  const missing = file.error?.code === 'markdown_missing';
  return <div className="markdown-panel">
    <div className="browser-toolbar markdown-toolbar">
      <strong title={file.path || href}>{baseName(href)}</strong>
      <div className="markdown-toggle" role="group" aria-label="Markdown view">
        <button type="button" aria-pressed={mode === 'preview'} onClick={() => choose('preview')}>Preview</button>
        <button type="button" aria-pressed={mode === 'edit'} onClick={() => choose('edit')}>Edit</button>
      </div>
      <span className="markdown-status" role="status">{file.loaded ? STATUS[file.status] : ''}</span>
      <button aria-label="Close browser" onClick={() => { void file.flush(); onClose(); }}>×</button>
    </div>
    {file.conflict && <div className="browser-error markdown-banner" role="alert">
      <span>This file changed on disk while you were editing.</span>
      <button type="button" onClick={() => void file.loadDisk()}>Load disk version</button>
      <button type="button" onClick={() => void file.keepMine()}>Keep mine</button>
    </div>}
    {file.error && <div className="browser-error markdown-banner" role="alert">
      <span>{missing ? `File no longer exists: ${file.path || href}` : `Could not ${file.error.op === 'write' ? 'save' : 'read'} the file: ${file.error.message}`}</span>
      <button type="button" onClick={file.retry}>Retry</button>
    </div>}
    {file.loaded && mode === 'preview' && <div className="markdown-scroll"><div className="markdown-column"><MessageMarkdown text={file.text} /></div></div>}
    {file.loaded && mode === 'edit' && <textarea ref={area} className="markdown-editor" aria-label="Markdown source" spellCheck={false} value={file.text}
      onChange={e => { caret.current = e.target.selectionStart; file.setText(e.target.value); }}
      onSelect={e => { caret.current = e.currentTarget.selectionStart; }}/>}
    {!file.loaded && !file.error && <p className="markdown-loading" role="status">Loading…</p>}
    {file.path && <div className="markdown-path"><PathActions variant="bar" path={file.path} href={href}/></div>}
  </div>;
}
