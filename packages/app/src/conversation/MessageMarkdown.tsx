import { Copy, ExternalLink, FolderOpen } from "lucide-react";
import "./MessageMarkdown.css";
import { BrowserContext } from "./browser-context";
import { MarkdownPanelContext, isMarkdownFile } from "./markdown-panel-context";
import { Fragment, createContext, memo, useEffect, useMemo, useRef, useState, useContext } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { useSatelliteMode } from "../desktop/satellite";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { Streamdown, defaultUrlTransform, type Components, type UrlTransform } from "streamdown";
import { createLazyCodePlugin } from "./lazyCodePlugin";
import remarkGfm from "remark-gfm";
import { GeneratedFile, InlineImage, InlineVideo, LocalPageContext, RemoteImage, RemoteVideo, isAudioFile, isGeneratedFile, isHtmlFile, isImageFile, isVideoFile } from "./GeneratedFile";
import { isHostedImageUrl, mediaBasename, remarkMediaPaths } from "./remark-media-paths";
import { ThreadChip, threadLinkId } from "./ThreadChip";
import { BoardChip } from "./BoardChip";
import { boardLinkId } from "../boards/board-links";
import { renderSpoken, splitSpoken } from "./voiceCallMarkup";
import { useSmoothStreamText } from "./useSmoothStreamText";
import { AttachmentReference, attachmentRefName, isAttachmentUrl } from "./messageAttachments";
import { LocalhostPreviewChips, PreviewConfirm, PreviewContext, PreviewErrorText, describePreviewError, PreviewExternalContext, normalizeLocalhostUrl, safeExternalUrl, useLocalhostPreview, type PreviewOpen } from "./localhostPreview";

// Hoisted so every message shares one stable plugin list and component map.
const remarkPlugins = [remarkGfm, remarkMediaPaths];
// Streamdown's default rehype chain (raw + sanitize + harden) would drop literal tags such as `<thread_id>` that
// react-markdown showed as text, and harden rewrites hrefs (trailing slash, default ports) that the host matches
// literally. Link/image safety stays with the urlTransform below, exactly as before.
const rehypePlugins: never[] = [];
const urlTransform: UrlTransform = (url, key, node) => isGeneratedFile(url) || isAttachmentUrl(url) || threadLinkId(url) || boardLinkId(url) ? url : defaultUrlTransform(url, key, node);
// Copy only: no download or fullscreen buttons.
const controls = { code: { copy: true, download: false }, table: { copy: true, download: false, fullscreen: false }, mermaid: false } as const;
const linkSafety = { enabled: false };
const hostedPath = (src: string) => { try { return new URL(src).pathname; } catch { return src; } };
const hostedMedia = (src: string, alt: string) => isVideoFile(hostedPath(src)) ? <RemoteVideo src={src} alt={alt} /> : isAudioFile(hostedPath(src)) ? <RemoteVideo src={src} alt={alt} audio /> : <RemoteImage src={src} alt={alt} />;
const localMedia = (href: string, alt: string) => isImageFile(href) ? <InlineImage href={href} alt={alt} /> : isVideoFile(href) ? <InlineVideo href={href} alt={alt} /> : isAudioFile(href) ? <InlineVideo href={href} alt={alt} audio /> : undefined;
/** The full message text, so local hrefs can be matched literally (the host only serves hrefs that appear verbatim in the message). */
const MessageTextContext = createContext("");
/** react-markdown percent-encodes urls; restore the literal form the host will find in the message. */
export function literalHref(src: string, text: string): string {
  if (text.includes(src)) return src;
  try { const decoded = decodeURI(src); if (text.includes(decoded)) return decoded; } catch { /* malformed escape */ }
  return src;
}
function MessageImage({ src, alt, ...rest }: React.ComponentProps<"img"> & { "data-href"?: string }) {
  const text = useContext(MessageTextContext);
  if (typeof src !== "string") return <img src={src} alt={alt} style={{maxWidth:"100%"}} />;
  if (isAttachmentUrl(src)) return <AttachmentReference name={attachmentRefName(src)} alt={alt || ""} />;
  if (isHostedImageUrl(src)) return hostedMedia(src, alt || mediaBasename(src));
  const href = rest["data-href"] ?? literalHref(src, text);
  return isGeneratedFile(href) ? (localMedia(href, alt || "") ?? <GeneratedFile href={href}>{alt || "Preview file"}</GeneratedFile>) : <img src={src} alt={alt} style={{maxWidth:"100%"}} />;
}
const components = {
  // Streamdown renders <strong> as a styled <span>; keep the semantic element.
  strong: ({ node: _node, ...props }: React.ComponentProps<"strong"> & { node?: unknown }) => <strong {...props} />,
  a: MessageLink,
  img: MessageImage,
} as unknown as Components;

/** `freddai://thread/<id>` opens that thread as a live chip. Web URLs open externally; local file paths open a preview/actions dialog; other schemes stay plain text. */
const noPreview: PreviewOpen = () => Promise.resolve();

function MessageLink({ children, href: rawHref, title }: React.ComponentProps<"a">) {
  const messageText = useContext(MessageTextContext);
  const href = rawHref && !/^https?:\/\//i.test(rawHref) ? literalHref(rawHref, messageText) : rawHref;
  const [error, setError] = useState(false);
  const [hostOpen, setHostOpen] = useState<{ where?: "device" | "mac"; code?: string }>({});
  const openExternalHost = useContext(PreviewExternalContext);
  const openBrowser = useContext(BrowserContext);
  const markdownPanel = useContext(MarkdownPanelContext);
  const previewOpen = useContext(PreviewContext);
  const resolvePage = useContext(LocalPageContext);
  const local = previewOpen && href ? normalizeLocalhostUrl(href) : undefined;
  const preview = useLocalhostPreview(local?.url ?? "", previewOpen ?? noPreview);
  const threadId = href ? threadLinkId(href) : undefined;
  if (threadId) return <ThreadChip threadId={threadId} title={title}>{children}</ThreadChip>;
  const boardId = href ? boardLinkId(href) : undefined;
  if (boardId) return <BoardChip boardId={boardId} title={title}>{children}</BoardChip>;
  if (href && isHostedImageUrl(href)) return hostedMedia(href, typeof children === "string" ? children : mediaBasename(href));
  if (href && isGeneratedFile(href)) {
    const media = localMedia(href, typeof children === "string" ? children : "");
    if (media) return media;
    if (isHtmlFile(href) && openBrowser && resolvePage && isTauri()) return <LocalPageLink href={href} openBrowser={openBrowser} resolve={resolvePage}>{children}</LocalPageLink>;
    if (isMarkdownFile(href) && markdownPanel) return <MarkdownPanelLink href={href} panel={markdownPanel}>{children}</MarkdownPanelLink>;
    return <GeneratedFile href={href}>{children}</GeneratedFile>;
  }
  let webUrl = false;
  try { webUrl = ["http:", "https:"].includes(new URL(href ?? "").protocol); } catch { /* Not an absolute URL. */ }
  if (!webUrl || !href) return <span title={title}>{children}</span>;
  const openSide = () => {
    if (!local) { openBrowser?.(href); return; }
    preview.click();
  };
  const localLabel = local?.url.replace(/^https?:\/\//, "") ?? "";
  const external = () => {
    setError(false);
    setHostOpen({});
    // A localhost link means the Mac's localhost: route through the host so a phone asks the Mac to open it.
    const safe = openExternalHost && normalizeLocalhostUrl(href) ? safeExternalUrl(href) : undefined;
    if (openExternalHost && safe) {
      openExternalHost(safe).then(r => setHostOpen({ where: r.where }), e => {
        console.error("preview_external_open_failed", { url: href, error: e });
        const text = e instanceof Error ? e.message : typeof e === "string" ? e : "";
        setHostOpen({ code: /^(external_\w+)/.exec(text)?.[1] ?? "external_open_failed" });
      });
      return;
    }
    if (isTauri()) void openUrl(href).catch(() => setError(true));
    else window.open(href, "_blank", "noopener,noreferrer");
  };
  return <><span className="message-web-link"><a href={href} title={title ?? href} target="_blank" rel="noopener noreferrer" onClick={event => {
    if (!isTauri()) return;
    event.preventDefault();
    setError(false);
    if ((local || openBrowser) && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { openSide(); return; }
    external();
  }}>{children}</a><span className="message-link-actions">
    <button type="button" title="Open in default browser" aria-label={`Open in default browser: ${href}`} onClick={external}><ExternalLink size={13} aria-hidden="true" /></button>
  </span></span>{hostOpen.where === "mac" && <small role="status">Opened on your Mac's default browser. localhost runs on your Mac, so this phone can't open it directly.</small>}{hostOpen.code && <small role="alert">Couldn’t open the browser ({hostOpen.code}). Copy the link and open it manually.</small>}{error && <small role="alert">Couldn’t open the browser. Copy the link and open it manually.</small>}{local && preview.state === "starting" && <small role="status">{describePreviewError("preview_server_starting", "", localLabel)}</small>}{local && preview.confirm && <PreviewConfirm label={localLabel} confirm={preview.confirm} onStart={preview.start} />}{local && preview.error && <PreviewErrorText code={preview.error.code} detail={preview.error.detail} label={localLabel} />}</>;
}

/** Local Markdown opens in the side panel (rendered, editable). */
function MarkdownPanelLink({ href, panel, children }: { href: string; panel: { open(href: string): void }; children: React.ReactNode }) {
  return <button type="button" className="generated-file-link" title={href} onClick={() => panel.open(href)}>{children}</button>;
}

/** Local HTML opens in the side browser panel; icons mirror web links (default app, reveal, copy path). */
function LocalPageLink({ href, openBrowser, resolve, children }: { href: string; openBrowser: (url: string) => void; resolve: (href: string) => Promise<{ url: string; path: string }>; children: React.ReactNode }) {
  const [error, setError] = useState("");
  const satellite = useSatelliteMode() === true;
  const act = (run: (page: { url: string; path: string }) => unknown) => { setError(""); void resolve(href).then(run).catch(e => setError(e instanceof Error ? e.message : String(e))); };
  // On a satellite Mac the file lives on the original Mac, so "default app" means the host-served preview URL.
  const openDefault = () => act(page => satellite ? openUrl(page.url) : openPath(page.path));
  return <><span className="message-web-link"><button type="button" className="generated-file-link" title={href} onClick={event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) openDefault();
    else act(page => openBrowser(page.url));
  }}>{children}</button><span className="message-link-actions">
    <button type="button" title="Open in default app" aria-label={`Open in default app: ${href}`} onClick={openDefault}><ExternalLink size={13} aria-hidden="true" /></button>
    {!satellite && <button type="button" title="Reveal in Finder" aria-label={`Reveal in Finder: ${href}`} onClick={() => act(page => revealItemInDir(page.path))}><FolderOpen size={13} aria-hidden="true" /></button>}
    <button type="button" title="Copy path" aria-label={`Copy path: ${href}`} onClick={() => act(page => navigator.clipboard.writeText(page.path))}><Copy size={13} aria-hidden="true" /></button>
  </span></span>{error && <small role="alert">{error}</small>}</>;
}

// Streamdown splits the text into blocks and memoizes them itself, so streaming re-renders only the last block
// and repairs unterminated markdown (remend) in it.
// New words fade in (soft blur to sharp) while text streams; the pacing hook feeds them at a reading rate.
const wordFade = { animation: "blurIn", duration: 420, easing: "cubic-bezier(.16, 1, .3, 1)", stagger: 14 } as const;
const prefersReducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
export const MessageMarkdown = memo(function MessageMarkdown({ text, streaming = false, voiceBubble = false }: { text: string; streaming?: boolean; /** Draw the `<spoken>` part of a voice-call reply in a bubble. */ voiceBubble?: boolean }) {
  const paced = useSmoothStreamText(text, streaming);
  const arriving = streaming || paced !== text;
  const parts = useMemo(() => voiceBubble && paced.includes("<") ? splitSpoken(paced, arriving) : [{ spoken: false, text: renderSpoken(paced, arriving) }], [paced, voiceBubble, arriving]);
  // Code fences stay plain monospace until this message is near the viewport; shiki loads only then (see lazyCodePlugin).
  const host = useRef<HTMLSpanElement>(null);
  const codePlugin = useMemo(() => createLazyCodePlugin(typeof IntersectionObserver === "undefined"), []);
  const plugins = useMemo(() => ({ code: codePlugin }), [codePlugin]);
  useEffect(() => {
    const root = host.current?.nextElementSibling;
    if (typeof IntersectionObserver === "undefined" || !root) { codePlugin.setNear(true); return; }
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { codePlugin.setNear(true); observer.disconnect(); } }, { rootMargin: "600px 0px" });
    observer.observe(root);
    return () => observer.disconnect();
  }, [codePlugin]);
  const markdown = (value: string) => <Streamdown className="message-markdown" urlTransform={urlTransform} remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components} plugins={plugins} controls={controls} linkSafety={linkSafety} isAnimating={streaming} animated={streaming && !prefersReducedMotion() ? wordFade : false} lineNumbers={false}>{value}</Streamdown>;
  return <MessageTextContext.Provider value={text}><span ref={host} hidden />{parts.map((part, i) => part.spoken ? <div key={i} className="voice-reply"><div className="voice-reply-bubble">{markdown(part.text)}</div></div> : <Fragment key={i}>{markdown(part.text)}</Fragment>)}<LocalhostPreviewChips text={text} /></MessageTextContext.Provider>;
});
