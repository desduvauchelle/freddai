import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Copy, Paperclip } from "lucide-react";
import type { Attachment } from "./types";
import { useGalleryImage } from "../conversation/LightboxGallery";
import { Lightbox, type LightboxToolbarSpec } from "../conversation/Lightbox";
import { useLightboxFlight } from "../conversation/lightboxFlight";

/** Load retained bytes only while a user has the preview open. */
export function AttachmentLabel({ file, icon, inline }: { file: Attachment; icon?: ReactNode; inline?: { alt: string; compact?: boolean } }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState<{ text: string; error: boolean } | undefined>();
  const trigger = useRef<HTMLButtonElement>(null);
  const isImage = file.mime.startsWith("image/");
  const gallery = useGalleryImage({ title: file.name, host: trigger, trigger: () => trigger.current, enabled: isImage && !error, open, setOpen });
  // The preview flies out of the thumbnail (the inline image, or the label chip) and back into it on close.
  const flight = useLightboxFlight({ getThumb: () => trigger.current?.querySelector("img") ?? trigger.current, instant: gallery.instant });
  const load = open || (!!inline && isImage);
  useEffect(() => {
    if (!load) return;
    let cancelled = false;
    setSource(""); setError("");
    invoke<string>("preview_attachment", { id: file.id }).then(value => {
      if (!cancelled) setSource(value);
    }, reason => { if (!cancelled) setError(String(reason)); });
    return () => { cancelled = true; };
  }, [load, file.id]);
  useEffect(() => { if (!open) setNote(undefined); }, [open]);
  const label = inline && isImage
    ? (source && !error ? <><img className="attachment-ref-image" src={source} alt={inline.alt || file.name} onError={() => setError("The image could not be displayed.")} />{inline.alt && <small>{inline.alt}</small>}</>
      : error ? <span role="alert" className="attachment-missing">Unable to load {file.name}: {error}</span>
      : <span role="status">Loading {file.name}…</span>)
    : <>{icon ?? <Paperclip size={12}/>}<span>{file.name}</span></>;
  if (!isImage) return label;
  // Only PNG can be written to the clipboard by WebKit, so Copy image is offered for PNGs only (never a button that would fail by design).
  const canCopy = file.mime === "image/png" && typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";
  const copyImage = () => {
    setNote(undefined);
    const blob = fetch(source).then(response => response.blob());
    navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).then(
      () => setNote({ text: "Image copied to the clipboard", error: false }),
      reason => setNote({ text: `Could not copy ${file.name}: ${reason instanceof Error ? reason.message : String(reason)}`, error: true }));
  };
  const toolbar: LightboxToolbarSpec = { primary: canCopy && source && !error ? [{ id: "copy", label: "Copy image", icon: Copy, run: copyImage }] : [] };
  const toast = note && <span className={`generated-media-toast${note.error ? " generated-media-toast-error" : ""}`} role={note.error ? "alert" : "status"}><span>{note.text}</span><button type="button" aria-label="Dismiss" onClick={() => setNote(undefined)}>×</button></span>;
  const dialog = <Lightbox open={open} onOpenChange={setOpen} gallery={gallery} flight={flight} toolbar={toolbar} toast={toast}
    trigger={<button ref={trigger} type="button" className="attachment-preview-trigger" aria-label={`Preview ${file.name}`} disabled={!!inline && !source}>{label}</button>}
    src={source} alt={file.name} title={file.name} description={`Image preview · ${Math.ceil(file.bytes / 1024)} KB`}
    onImageError={() => setError("The image could not be displayed.")}
    media={source && !error ? undefined : error ? <p role="alert">Unable to preview this image: {error}</p> : <p role="status">Loading image…</p>} />;
  return inline ? <span className="attachment-ref" data-compact={inline.compact ? "true" : undefined}>{dialog}</span> : dialog;
}
