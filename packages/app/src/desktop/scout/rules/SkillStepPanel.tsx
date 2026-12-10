/**
 * "Use a skill" step panel. Each bucket owns private skill folders (see ../buckets/bucket-skills.ts); nothing here touches the shared skills store
 * except the one-time "Start from an existing skill" copy. Every API failure shows inline and is logged with console.error.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { scoutInvoke as invoke } from "../scout-invoke";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ChevronDown, ChevronRight, Download, File as FileIcon, FileImage, FileJson, FilePlus, FileText, FileType, Folder, FolderOpen, FolderPlus, MoreHorizontal, Replace, Trash2, TriangleAlert, Upload } from "lucide-react";
import { Badge } from "@freddai/ui/components/badge";
import { Button } from "@freddai/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@freddai/ui/components/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { Input } from "@freddai/ui/components/input";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@freddai/ui/components/resizable";
import { ScrollArea } from "@freddai/ui/components/scroll-area";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { listenNativeDrops } from "../../native-drops";
import { bucketSkills, skillMdPath, type SkillEntry } from "../buckets/bucket-skills";
import { PdfViewer } from "../../../pdf/PdfViewer";
import { IMAGE_MIME, SKILL_NAME_RE, buildTree, extOf, fileKind, footerSummary, formatSize, isTextFile, joinPath, limitChildren, skillTemplate, type TreeNode } from "./skill-tree";

type Props = { bucketId: string; skillName?: string; onSkillNameChange?: (name: string) => void };
type Loaded = { exists: boolean; dir: string; entries: SkillEntry[] };

const msg = (e: unknown): string => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));
const toBase64 = (buf: ArrayBuffer): string => { let s = ""; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const parentOf = (p: string): string => p.slice(0, p.lastIndexOf("/"));

function ErrorLine({ error, onDismiss }: { error: string; onDismiss?: () => void }) {
  if (!error) return null;
  return <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive"><TriangleAlert className="mt-0.5 size-3.5 shrink-0" /><span className="min-w-0 flex-1 break-words">{error}</span>{onDismiss && <button type="button" className="shrink-0 underline" onClick={onDismiss}>Dismiss</button>}</div>;
}

function FileGlyph({ name, dir, open }: { name: string; dir?: boolean; open?: boolean }) {
  const cls = "size-3.5 shrink-0 text-muted-foreground";
  if (dir) return open ? <FolderOpen className={cls} /> : <Folder className={cls} />;
  const k = fileKind(name);
  if (k === "markdown" || k === "text") return extOf(name) === "json" ? <FileJson className={cls} /> : <FileText className={cls} />;
  if (k === "pdf") return <FileType className={cls} />;
  if (k === "image") return <FileImage className={cls} />;
  return <FileIcon className={cls} />;
}

/* ---------------------------------------------------------------- empty state */

function EmptyState({ bucketId, initialName, onCreated }: { bucketId: string; initialName: string; onCreated: (name: string) => void }) {
  const [mode, setMode] = useState<"choose" | "shared" | "blank">("choose");
  const [shared, setShared] = useState<string[] | null>(null);
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fail = (what: string, e: unknown) => { console.error(`[SkillStepPanel] ${what} failed`, e); setError(`${what} failed: ${msg(e)}`); };

  const openShared = async () => {
    setMode("shared"); setError("");
    try {
      const r = await invoke<{ skills: { name: string; scope: string }[] }>("skills", { request: { project: null, action: "list" } });
      setShared([...new Set(r.skills.filter(s => s.scope === "global").map(s => s.name))].sort());
    } catch (e) { setShared([]); fail("Loading shared skills", e); }
  };
  const copyShared = async (n: string) => {
    setBusy(true); setError("");
    try { const r = await bucketSkills.createFromShared(bucketId, n); onCreated(r.skill); } catch (e) { fail(`Copying "${n}"`, e); } finally { setBusy(false); }
  };
  const createBlank = async () => {
    const n = name.trim();
    if (!SKILL_NAME_RE.test(n)) { setError("Skill names use lowercase letters, numbers and dashes (e.g. tone-of-voice)."); return; }
    setBusy(true); setError("");
    try { await bucketSkills.mkdir(bucketId, n); await bucketSkills.writeText(bucketId, skillMdPath(n), skillTemplate(n)); onCreated(n); } catch (e) { fail("Creating the skill", e); } finally { setBusy(false); }
  };

  return <div className="grid gap-3 rounded-md border border-dashed p-4" data-testid="skill-empty">
    <div><div className="text-sm font-medium">{initialName ? `Skill "${initialName}" has no folder in this bucket yet` : "This step needs a skill"}</div><p className="text-xs text-muted-foreground">Skills here belong to this bucket only and are used only when it runs.</p></div>
    {mode === "choose" && <div className="flex flex-wrap gap-2"><Button variant="outline" size="sm" onClick={() => void openShared()}>Start from an existing skill</Button><Button variant="outline" size="sm" onClick={() => { setMode("blank"); setError(""); }}>New blank skill</Button></div>}
    {mode === "shared" && <div className="grid gap-2">
      <div className="text-xs font-medium">Pick a skill to copy into this bucket</div>
      {shared === null ? <div className="text-xs text-muted-foreground">Loading skills…</div> : shared.length === 0 ? <div className="text-xs text-muted-foreground">No shared skills found.</div> : <ScrollArea className="max-h-48 rounded-md border"><ul className="p-1">{shared.map(n => <li key={n}><button type="button" disabled={busy} className="w-full rounded px-2 py-1 text-left text-sm hover:bg-accent disabled:opacity-50" onClick={() => void copyShared(n)}>{n}</button></li>)}</ul></ScrollArea>}
      <div><Button variant="ghost" size="xs" onClick={() => { setMode("choose"); setError(""); }}>Back</Button></div>
    </div>}
    {mode === "blank" && <form className="grid gap-2" onSubmit={e => { e.preventDefault(); void createBlank(); }}>
      <label className="text-xs font-medium" htmlFor="skill-name-input">Skill name</label>
      <Input id="skill-name-input" value={name} onChange={e => setName(e.target.value)} placeholder="tone-of-voice" autoFocus />
      <div className="flex gap-2"><Button type="submit" size="sm" disabled={busy || !name.trim()}>Create skill</Button><Button type="button" variant="ghost" size="sm" onClick={() => { setMode("choose"); setError(""); }}>Back</Button></div>
    </form>}
    <ErrorLine error={error} onDismiss={() => setError("")} />
  </div>;
}

/* ---------------------------------------------------------------- tree */

type TreeCtx = { selected: string; open: Set<string>; more: Set<string>; toggle: (p: string) => void; showMore: (p: string) => void; select: (n: TreeNode) => void; onReplace: (n: TreeNode) => void; onDownload: (n: TreeNode) => void; onDelete: (n: TreeNode) => void };

function Row({ node, depth, ctx, skill }: { node: TreeNode; depth: number; ctx: TreeCtx; skill: string }) {
  const isDir = node.kind === "dir", isOpen = ctx.open.has(node.path), isSelected = ctx.selected === node.path;
  const protectedFile = node.path === skillMdPath(skill);
  const { shown, hidden } = limitChildren(node.children, ctx.more.has(node.path));
  return <li role="none">
    <div role="treeitem" aria-selected={isSelected} aria-expanded={isDir ? isOpen : undefined} data-testid="skill-row" data-path={node.path}
      className={`group flex items-center gap-1 rounded px-1 py-0.5 text-sm ${isSelected ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"}`} style={{ paddingLeft: 4 + depth * 14 }}>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" onClick={() => { if (isDir) ctx.toggle(node.path); ctx.select(node); }}>
        {isDir ? (isOpen ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />) : <span className="w-3 shrink-0" />}
        <FileGlyph name={node.name} dir={isDir} open={isOpen} />
        <span className="truncate">{node.name}</span>
        {!isDir && <span className="ml-auto shrink-0 pl-2 text-[10px] text-muted-foreground">{formatSize(node.size)}</span>}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-xs" aria-label={`Actions for ${node.name}`} className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100"><MoreHorizontal /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {!isDir && <DropdownMenuItem onSelect={() => ctx.onReplace(node)}><Replace />Replace…</DropdownMenuItem>}
          {!isDir && <DropdownMenuItem onSelect={() => ctx.onDownload(node)}><Download />Download</DropdownMenuItem>}
          {!protectedFile && <>{!isDir && <DropdownMenuSeparator />}<DropdownMenuItem variant="destructive" onSelect={() => ctx.onDelete(node)}><Trash2 />Delete…</DropdownMenuItem></>}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    {isDir && isOpen && <ul role="group">
      {shown.map(c => <Row key={c.path} node={c} depth={depth + 1} ctx={ctx} skill={skill} />)}
      {hidden > 0 && <li role="none"><button type="button" className="py-0.5 text-xs text-muted-foreground underline" style={{ paddingLeft: 4 + (depth + 1) * 14 + 16 }} onClick={() => ctx.showMore(node.path)}>+ {hidden} more</button></li>}
      {node.children.length === 0 && <li role="none" className="py-0.5 text-xs text-muted-foreground" style={{ paddingLeft: 4 + (depth + 1) * 14 + 16 }}>Empty folder</li>}
    </ul>}
  </li>;
}

/* ---------------------------------------------------------------- viewers */

function PdfPreview({ bytes, name }: { bytes: Uint8Array; name: string }) {
  return <div className="h-[min(70vh,640px)] min-h-[320px]"><PdfViewer data={bytes} name={name} /></div>;
}

function FileActions({ onReplace, onDownload, onDelete, canDelete }: { onReplace: () => void; onDownload: () => void; onDelete: () => void; canDelete: boolean }) {
  return <div className="flex gap-1.5"><Button variant="outline" size="xs" onClick={onReplace}><Replace />Replace</Button><Button variant="outline" size="xs" onClick={onDownload}><Download />Download</Button>{canDelete && <Button variant="outline" size="xs" onClick={onDelete}><Trash2 />Delete</Button>}</div>;
}

/* ---------------------------------------------------------------- main view */

function SkillBrowser({ bucketId, skill, data, reload }: { bucketId: string; skill: string; data: Loaded; reload: () => Promise<void> }) {
  const tree = useMemo(() => buildTree(data.entries, skill), [data.entries, skill]);
  const byPath = useMemo(() => new Map(data.entries.map(e => [e.path, e])), [data.entries]);
  const [selected, setSelected] = useState(skillMdPath(skill));
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [more, setMore] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState(""); const [saved, setSaved] = useState(""); const [loadingText, setLoadingText] = useState(false);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [imgUrl, setImgUrl] = useState("");
  const [del, setDel] = useState<TreeNode | null>(null);
  const [create, setCreate] = useState<"file" | "folder" | null>(null);
  const [newName, setNewName] = useState("");
  const [dropping, setDropping] = useState(false);
  const replaceInput = useRef<HTMLInputElement>(null); const uploadInput = useRef<HTMLInputElement>(null); const replaceTarget = useRef("");
  const dropZone = useRef<HTMLDivElement>(null);

  const selEntry = byPath.get(selected);
  const selNode: TreeNode | null = selEntry ? { name: selEntry.name, path: selEntry.path, kind: selEntry.kind, size: selEntry.size, mtime: selEntry.mtime, children: [] } : null;
  const selIsFile = selEntry?.kind === "file";
  const kind = selIsFile ? fileKind(selEntry!.name) : "other";
  const dirty = selIsFile && isTextFile(selEntry!.name) && !loadingText && text !== saved;
  const targetDir = selEntry?.kind === "dir" ? selected : selIsFile ? parentOf(selected) : skill;

  const fail = useCallback((what: string, e: unknown) => { console.error(`[SkillStepPanel] ${what} failed`, e); setError(`${what} failed: ${msg(e)}`); }, []);
  const guard = async (what: string, fn: () => Promise<void>) => { setBusy(true); setError(""); try { await fn(); } catch (e) { fail(what, e); } finally { setBusy(false); } };

  // Warn when closing the window with unsaved edits.
  useEffect(() => { if (!dirty) return; const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; }; window.addEventListener("beforeunload", h); return () => window.removeEventListener("beforeunload", h); }, [dirty]);

  // Load the selected file.
  useEffect(() => {
    if (!selIsFile) return;
    let dead = false; const name = selEntry!.name; const k = fileKind(name);
    setBytes(null); setImgUrl("");
    if (k === "markdown" || k === "text") {
      setLoadingText(true);
      bucketSkills.readText(bucketId, selected).then(t => { if (!dead) { setText(t); setSaved(t); setLoadingText(false); } }).catch(e => { if (!dead) fail(`Reading ${selected}`, e); }).finally(() => { if (!dead) setLoadingText(false); });
    } else if (k === "pdf" || k === "image") {
      bucketSkills.readBytes(bucketId, selected).then(b => { if (!dead) setBytes(b); }).catch(e => { if (!dead) fail(`Reading ${selected}`, e); });
    }
    return () => { dead = true; };
  }, [bucketId, selected, selIsFile, selEntry?.mtime, selEntry?.size]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (kind !== "image" || !bytes) return;
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: IMAGE_MIME[extOf(selected)] ?? "application/octet-stream" }));
    setImgUrl(url); return () => URL.revokeObjectURL(url);
  }, [bytes, kind, selected]);

  const confirmLeave = () => !dirty || window.confirm("You have unsaved changes. Discard them?");
  const select = (n: TreeNode) => { if (n.path === selected || !confirmLeave()) return; setError(""); setSelected(n.path); };
  const toggle = (p: string) => setOpen(prev => { const s = new Set(prev); if (s.has(p)) s.delete(p); else s.add(p); return s; });
  const showMore = (p: string) => setMore(prev => new Set(prev).add(p));
  const expandTo = (dir: string) => setOpen(prev => { const s = new Set(prev); for (let d = dir; d.includes("/"); d = parentOf(d)) s.add(d); s.add(dir); return s; });

  const save = () => guard(`Saving ${selected}`, async () => { await bucketSkills.writeText(bucketId, selected, text); setSaved(text); await reload(); });
  const download = (n: { path: string; name: string }) => guard(`Downloading ${n.name}`, async () => {
    const b = await bucketSkills.readBytes(bucketId, n.path);
    const url = URL.createObjectURL(new Blob([b as BlobPart])); const a = document.createElement("a"); a.href = url; a.download = n.name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const askReplace = (n: { path: string }) => { replaceTarget.current = n.path; replaceInput.current?.click(); };
  const doReplace = (file: File) => guard(`Replacing ${replaceTarget.current}`, async () => { await bucketSkills.replace(bucketId, replaceTarget.current, { dataBase64: toBase64(await file.arrayBuffer()) }); if (replaceTarget.current === selected) setSaved(""); await reload(); });
  const doUpload = (files: File[]) => guard("Uploading files", async () => {
    const errs: string[] = []; let last = "";
    for (const f of files) { try { const p = joinPath(targetDir, f.name); await bucketSkills.upload(bucketId, p, { dataBase64: toBase64(await f.arrayBuffer()) }); last = p; } catch (e) { console.error(`[SkillStepPanel] Uploading ${f.name} failed`, e); errs.push(`${f.name}: ${msg(e)}`); } }
    await reload(); expandTo(targetDir); if (last && !errs.length && confirmLeave()) setSelected(last);
    if (errs.length) throw new Error(errs.join("; "));
  });
  const doUploadPaths = async (paths: string[]) => guard("Uploading dropped files", async () => {
    const errs: string[] = [];
    for (const sp of paths) { const name = sp.split(/[\\/]/).pop() ?? sp; try { await bucketSkills.upload(bucketId, joinPath(targetDir, name), { sourcePath: sp }); } catch (e) { console.error(`[SkillStepPanel] Uploading ${sp} failed`, e); errs.push(`${name}: ${msg(e)}`); } }
    await reload(); expandTo(targetDir); if (errs.length) throw new Error(errs.join("; "));
  });
  const doCreate = () => guard(create === "folder" ? "Creating the folder" : "Creating the file", async () => {
    const p = joinPath(targetDir, newName);
    if (byPath.has(p)) throw new Error(`${p} already exists`);
    if (create === "folder") await bucketSkills.mkdir(bucketId, p); else await bucketSkills.writeText(bucketId, p, "");
    await reload(); expandTo(targetDir); if (create === "folder") expandTo(p); else if (confirmLeave()) setSelected(p);
    setCreate(null); setNewName("");
  });
  const doDelete = () => { const n = del; if (!n) return; return guard(`Deleting ${n.path}`, async () => { await bucketSkills.delete(bucketId, n.path); if (selected === n.path || selected.startsWith(`${n.path}/`)) { setText(""); setSaved(""); setSelected(skillMdPath(skill)); } setDel(null); await reload(); }); };

  // ⌘S / Ctrl+S saves while focus is inside this panel.
  const onKeyDown = (e: React.KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); if (dirty && !busy) void save(); } };

  // Native file drops (paths) from the OS; only handled when released over the drop zone.
  useEffect(() => {
    let off: (() => void) | undefined; let dead = false;
    const inside = (p: { x: number; y: number }) => { const r = dropZone.current?.getBoundingClientRect(); if (!r) return false; const s = window.devicePixelRatio || 1; const x = p.x / s, y = p.y / s; return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; };
    listenNativeDrops(getCurrentWindow().label, ev => {
      if (ev.type === "leave") setDropping(false);
      else if (ev.type === "enter" || ev.type === "over") setDropping(inside(ev.position));
      else if (ev.type === "drop") { setDropping(false); if (inside(ev.position) && ev.paths.length) void doUploadPaths(ev.paths); }
    }).then(u => { if (dead) u(); else off = u; }).catch(e => { if (!dead) fail("Listening for file drops", e); });
    return () => { dead = true; off?.(); };
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const narrow = useNarrow();
  const ctx: TreeCtx = { selected, open, more, toggle, showMore, select, onReplace: askReplace, onDownload: download, onDelete: setDel };
  const rootLimit = limitChildren(tree, more.has(skill));

  return <TooltipProvider><div className="grid gap-2" data-testid="skill-browser" onKeyDown={onKeyDown}>
    <ErrorLine error={error} onDismiss={() => setError("")} />
    <div className={`${narrow ? "h-[640px]" : "h-[420px]"} overflow-hidden rounded-md border`}>
      <ResizablePanelGroup orientation={narrow ? "vertical" : "horizontal"}>
        <ResizablePanel defaultSize="38%" minSize="22%">
          <div className="flex h-full flex-col">
            <div className="flex items-center gap-1 border-b p-1">
              <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="xs" aria-label="Upload files" disabled={busy} onClick={() => uploadInput.current?.click()}><Upload />Upload</Button></TooltipTrigger><TooltipContent>Upload files into {targetDir}</TooltipContent></Tooltip>
              <Button variant="ghost" size="xs" disabled={busy} onClick={() => { setCreate("folder"); setNewName(""); }}><FolderPlus />Folder</Button>
              <Button variant="ghost" size="xs" disabled={busy} onClick={() => { setCreate("file"); setNewName(""); }}><FilePlus />File</Button>
              <Badge variant="secondary" className="ml-auto max-w-24 truncate" title={data.dir}>{skill}</Badge>
            </div>
            <ScrollArea className="min-h-0 flex-1"><ul role="tree" aria-label={`${skill} files`} className="p-1">
              {rootLimit.shown.map(n => <Row key={n.path} node={n} depth={0} ctx={ctx} skill={skill} />)}
              {rootLimit.hidden > 0 && <li role="none"><button type="button" className="px-5 py-0.5 text-xs text-muted-foreground underline" onClick={() => showMore(skill)}>+ {rootLimit.hidden} more</button></li>}
            </ul></ScrollArea>
            <div ref={dropZone} data-testid="skill-dropzone" className={`flex items-center justify-between gap-2 border-t px-2 py-1.5 text-xs text-muted-foreground ${dropping ? "bg-accent text-accent-foreground" : ""}`}
              onDragOver={e => { e.preventDefault(); setDropping(true); }} onDragLeave={() => setDropping(false)} onDrop={e => { e.preventDefault(); setDropping(false); if (e.dataTransfer.files.length) void doUpload([...e.dataTransfer.files]); }}>
              <span data-testid="skill-footer">{footerSummary(data.entries)}</span><span>{dropping ? "Release to upload" : "Drop files here"}</span>
            </div>
          </div>
        </ResizablePanel>
        <ResizableHandle withHandle />
        <ResizablePanel defaultSize="62%" minSize="30%">
          <div className="flex h-full min-w-0 flex-col" data-testid="skill-viewer">
            {!selEntry ? <div className="p-3 text-sm text-muted-foreground">Select a file.</div> : selEntry.kind === "dir" ? <div className="p-3 text-sm text-muted-foreground">Folder {selEntry.path}. Upload, add a file or a folder into it from the toolbar.</div> :
              <>
                <div className="flex items-center gap-2 border-b px-3 py-1.5"><span className="min-w-0 flex-1 truncate text-sm font-medium" title={selEntry.path}>{selEntry.name}</span>
                  {isTextFile(selEntry.name) ? <><span className="text-xs text-muted-foreground" data-testid="skill-save-status">{loadingText ? "Loading…" : dirty ? "Unsaved changes" : "Saved"}</span><Button size="xs" disabled={!dirty || busy} onClick={() => void save()}>Save</Button></> : <span className="text-xs text-muted-foreground">{formatSize(selEntry.size)}</span>}
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                  {isTextFile(selEntry.name) ? <textarea aria-label={`Contents of ${selEntry.name}`} spellCheck={false} disabled={loadingText} className="size-full min-h-[300px] resize-none bg-transparent p-3 font-mono text-xs outline-none" value={text} onChange={e => setText(e.target.value)} />
                    : <div className="grid content-start gap-3 p-3">
                      <div className="grid gap-0.5 text-xs text-muted-foreground"><div className="text-sm text-foreground">{selEntry.name}</div><div>{formatSize(selEntry.size)} · modified {new Date(selEntry.mtime).toLocaleString()}</div></div>
                      <FileActions canDelete={selEntry.path !== skillMdPath(skill)} onReplace={() => askReplace(selEntry)} onDownload={() => void download(selEntry)} onDelete={() => setDel(selNode)} />
                      {kind === "pdf" && (bytes ? <PdfPreview bytes={bytes} name={selEntry.name} /> : <div className="text-xs text-muted-foreground">Loading preview…</div>)}
                      {kind === "image" && (imgUrl ? <img src={imgUrl} alt={selEntry.name} className="max-h-72 max-w-full rounded border object-contain" /> : <div className="text-xs text-muted-foreground">Loading preview…</div>)}
                      {kind === "other" && <div className="text-xs text-muted-foreground">No preview for this file type.</div>}
                    </div>}
                </div>
              </>}
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>

    <input ref={replaceInput} type="file" className="hidden" data-testid="skill-replace-input" onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void doReplace(f); }} />
    <input ref={uploadInput} type="file" multiple className="hidden" data-testid="skill-upload-input" onChange={e => { const fs = [...(e.target.files ?? [])]; e.target.value = ""; if (fs.length) void doUpload(fs); }} />

    <Dialog open={!!del} onOpenChange={o => { if (!o) setDel(null); }}>
      <DialogContent><DialogHeader><DialogTitle>Delete {del?.kind === "dir" ? "folder" : "file"}?</DialogTitle><DialogDescription>{del?.path} will be removed from this bucket{del?.kind === "dir" ? " with everything inside it" : ""}. This cannot be undone.</DialogDescription></DialogHeader>
        <DialogFooter><Button variant="outline" onClick={() => setDel(null)}>Cancel</Button><Button variant="destructive" disabled={busy} onClick={() => void doDelete()}>Delete</Button></DialogFooter></DialogContent>
    </Dialog>
    <Dialog open={!!create} onOpenChange={o => { if (!o) setCreate(null); }}>
      <DialogContent><form onSubmit={e => { e.preventDefault(); void doCreate(); }}><DialogHeader><DialogTitle>New {create}</DialogTitle><DialogDescription>Created in {targetDir}.</DialogDescription></DialogHeader>
        <Input aria-label={`New ${create} name`} className="my-3" autoFocus value={newName} onChange={e => setNewName(e.target.value)} placeholder={create === "file" ? "notes.md" : "references"} />
        <DialogFooter><Button type="button" variant="outline" onClick={() => setCreate(null)}>Cancel</Button><Button type="submit" disabled={busy || !newName.trim()}>Create</Button></DialogFooter></form></DialogContent>
    </Dialog>
  </div></TooltipProvider>;
}

/* ---------------------------------------------------------------- entry */

export function SkillStepPanel({ bucketId, skillName, onSkillNameChange }: Props) {
  const [skill, setSkill] = useState(skillName ?? "");
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { setSkill(skillName ?? ""); }, [skillName]);

  const reload = useCallback(async () => {
    if (!skill) { setData(null); return; }
    try { const r = await bucketSkills.list(bucketId, skill); setData({ exists: r.exists, dir: r.dir, entries: r.entries }); setError(""); }
    catch (e) { console.error("[SkillStepPanel] Listing the skill failed", e); setError(`Listing "${skill}" failed: ${msg(e)}`); }
  }, [bucketId, skill]);
  useEffect(() => { setData(null); void reload(); }, [reload]);

  const created = (name: string) => { setSkill(name); onSkillNameChange?.(name); };

  if (!skill || (data && !data.exists)) return <EmptyState bucketId={bucketId} initialName={skill} onCreated={created} />;
  if (!data) return <div className="grid gap-2"><ErrorLine error={error} /><div className="text-xs text-muted-foreground">{error ? "" : "Loading skill…"}</div></div>;
  return <div className="grid gap-2"><ErrorLine error={error} /><SkillBrowser bucketId={bucketId} skill={skill} data={data} reload={reload} /></div>;
}

/** True on phone-width or touch-only viewports (<=680px or coarse pointer), live-updating. */
function useNarrow(): boolean {
  const q = "(max-width: 680px), (pointer: coarse)";
  const [m, setM] = useState(() => typeof matchMedia === "function" && matchMedia(q).matches);
  useEffect(() => { if (typeof matchMedia !== "function") return; const mq = matchMedia(q); const on = () => setM(mq.matches); on(); mq.addEventListener("change", on); return () => mq.removeEventListener("change", on); }, []);
  return m;
}
