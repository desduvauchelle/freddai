import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryTab } from '../../src/desktop/commander/CommanderMemory';
import '../../src/desktop/commander/commander.css';
const dark = new URLSearchParams(location.search).get('theme') === 'dark';
const base = { kind: 'fact', confidence: 0.9, pinned: false, status: 'active', project: null, source_thread: null, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z' };
const data: any[] = [
  { ...base, id: '1', kind: 'preference', pinned: true, text: 'Prefers short replies with a TLDR first.', source: { kind: 'owner_message', thread: 'thr-42', message_id: 'msg-7', quote: 'Always lead with a TLDR.' } },
  { ...base, id: '2', text: 'Staging deploys go through the release workflow.', source: { kind: 'execution_evidence', note: 'Observed in run #118', verified_at: 1762000000 } },
  { ...base, id: '3', kind: 'person', text: 'Luc handles the QuickBooks reconciliation.', source: { kind: 'external', note: 'From the shared finance doc' } },
  { ...base, id: '4', text: 'Denis probably works Tuesday mornings on video.', source: { kind: 'assistant_inference' } },
  { ...base, id: '5', text: 'Lives in Berlin.', supersedes: '6', source: { kind: 'owner_message', quote: 'I moved to Berlin.', verified_at: 1762000000 }, valid_from: 1762000000 },
  { ...base, id: '6', text: 'Lives in Paris.', superseded_by: '5', source: { kind: 'owner_message' } },
  { ...base, id: '7', kind: 'project', text: 'Freddai ships on a weekly cadence.' },
];
(window as any).__invokeStub = true;
(window as any).__TAURI_INTERNALS__ = { invoke: async (cmd: string) => cmd === 'commander_memory' ? data : {} };
document.documentElement.classList.toggle('dark', dark);
const v = dark ? { '--border': '#3a3a3f', '--background': '#18181b', '--foreground': '#eee', '--muted-foreground': '#9a9aa2', '--card': '#202024', '--primary': '#e8e8ea', '--primary-foreground': '#18181b', '--muted': '#2a2a2e' } : { '--border': '#ddd', '--background': '#fff', '--foreground': '#222', '--muted-foreground': '#666', '--card': '#fafafa', '--primary': '#222', '--primary-foreground': '#fff', '--muted': '#eee' };
document.body.style.background = v['--background'];
createRoot(document.getElementById('root')!).render(<main style={{ maxWidth: 760, margin: 'auto', padding: 16, fontFamily: 'system-ui', color: v['--foreground'], ...v } as React.CSSProperties}><MemoryTab /></main>);
