// Offline Office v2 fixture: mounts OfficeSwitch (v2) with synthetic sessions. ?variant=mini|full
import { createRoot } from 'react-dom/client';
import { OfficeSwitch } from '../../src/office2/OfficeSwitch';
import type { Project, Session } from '../../src/desktop/types';

localStorage.setItem('freddai.office.version.v1', 'v2');
localStorage.setItem('freddai.office.recent-only.v1', 'false');
const variant = new URLSearchParams(location.search).get('variant') === 'full' ? 'full' : 'mini';
const NOW = Date.now();
const colors = ['#5b7fd1', '#d15b7f', '#4cae7e', '#e2b34a', '#9b6bd1', '#4fb8c9'];
const names = ['Freddai', 'Landing page', 'Billing API', 'Mobile companion', 'Docs', 'Infra'];
const projects: Project[] = names.map((name, i) => ({ id: `p${i}`, name, path: `/p/${i}`, color: colors[i], policy: 'inherit', account: null, last: null }));
const msgs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: '' }));
const pending = { id: 1, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } } as never;
const specs: [string, number, string, number, boolean?, number?][] = [
  ['t1', 0, 'running', 12], ['t2', 0, 'running', 8], ['t3', 1, 'waiting', 5, true], ['t4', 1, 'review', 4],
  ['t5', 2, 'done', 9], ['t6', 3, 'failed', 3], ['t7', 4, 'starting', 1], ['t8', 5, 'running', 6, false, 20 * 60_000],
];
const sessions: Session[] = specs.map(([id, p, status, user, wait, age], i) => ({
  id, title: `Thread ${id} on ${names[p]}`, project: `p${p}`, account: 'a', status, updated: NOW - (age ?? (i + 1) * 10_000),
  provider_id: null, messages: msgs(user * 2), pending: wait ? pending : null, error: status === 'failed' ? 'boom' : null,
} as unknown as Session));
createRoot(document.getElementById('root')!).render(
  <div style={{ padding: 16, width: variant === 'mini' ? 900 : undefined, position: 'relative' }}>
    <OfficeSwitch variant={variant} sessions={sessions} projects={projects} schedules={[]} now={NOW} onOpenThread={() => {}} onClose={() => {}} />
  </div>);
