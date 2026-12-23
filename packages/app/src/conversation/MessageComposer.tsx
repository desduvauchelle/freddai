import type { ClipboardEvent, ComponentProps, KeyboardEvent, ReactNode, Ref } from 'react';
import { Paperclip } from 'lucide-react';
import { Textarea } from '@freddai/ui/components/textarea';
import { filesToAttach } from './paste-files';
import { SuggestTextarea, type SuggestContext, type SuggestLoader } from '../desktop/ComposerSuggest';

export type MessageInputProps = Omit<ComponentProps<typeof Textarea>, 'value' | 'onChange' | 'ref'> & {
  value: string;
  onValueChange: (value: string) => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  threadId?: string;
  suggestions?: { context: SuggestContext; loader?: SuggestLoader };
  onSend?: (steer: boolean) => void;
  keyboard?: 'desktop' | 'adaptive' | 'modifier';
  /** Files pasted from the clipboard (screenshots, copied files). Real text pastes (Word, Excel) stay text pastes. */
  onPasteFiles?: (files: File[]) => void;
};

/** One message input: suggestions consume keys first; IME and soft Return never send accidentally. */
export function MessageInput({ value, onValueChange, inputRef, threadId, suggestions, onSend, keyboard = 'desktop', onKeyDown, onPaste, onPasteFiles, ...props }: MessageInputProps) {
  function paste(e: ClipboardEvent<HTMLTextAreaElement>) {
    onPaste?.(e);
    if (e.defaultPrevented || !onPasteFiles) return;
    const files = filesToAttach(e.clipboardData);
    if (!files) return;
    e.preventDefault();
    onPasteFiles(files);
  }
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    onKeyDown?.(e);
    if (e.defaultPrevented || !onSend || e.key !== 'Enter' || e.shiftKey || e.altKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    const modifier = e.metaKey || e.ctrlKey;
    const softReturn = keyboard === 'adaptive' && window.matchMedia?.('(pointer: coarse)').matches;
    if (!modifier && (keyboard === 'modifier' || softReturn)) return;
    e.preventDefault();
    onSend(modifier);
  }
  return suggestions
    ? <SuggestTextarea {...props} data-thread-id={threadId} value={value} onValueChange={onValueChange} composerRef={inputRef} context={suggestions.context} loader={suggestions.loader} onKeyDown={keyDown} onPaste={paste} />
    : <Textarea {...props} data-thread-id={threadId} ref={inputRef} value={value} onChange={e => onValueChange(e.target.value)} onKeyDown={keyDown} onPaste={paste} />;
}

export type MessageComposerProps = {
  input: MessageInputProps;
  onSend: (steer: boolean) => void;
  beforeInput?: ReactNode;
  afterInput?: ReactNode;
  tools: ReactNode;
  afterTools?: ReactNode;
  className?: string;
  toolsClassName?: string;
  /** A file is being dragged over this composer: show the drop affordance. */
  dropActive?: boolean;
  /** Files in the current drag, when known: the cue says "Drop N files to attach" for N > 1. */
  dropCount?: number;
};

/** Existing composer layout shared by new threads, replies and companion web views.
 * Owners retain draft/attachment state and platform actions; this owns input and submit behavior. */
export function MessageComposer({ input, onSend, beforeInput, afterInput, tools, afterTools, className = 'chat-composer', toolsClassName = 'chat-composer-tools', dropActive, dropCount }: MessageComposerProps) {
  return <form className={className} data-drop-active={dropActive ? 'true' : undefined} onSubmit={e => { e.preventDefault(); onSend(false); }}>
    {beforeInput}
    <MessageInput {...input} onSend={onSend} />
    {afterInput}
    <div className={toolsClassName}>{tools}</div>
    {afterTools}
    {/* Only owners that support file drops pass dropActive (even false); the cue stays mounted so it can fade out. */}
    {dropActive !== undefined && <div className="composer-drop-cue" aria-hidden="true"><Paperclip size={13} />{dropCount && dropCount > 1 ? `Drop ${dropCount} files to attach` : 'Drop to attach'}</div>}
  </form>;
}
