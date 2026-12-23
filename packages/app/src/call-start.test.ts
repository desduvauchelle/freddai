import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(__dirname, 'call-start.css'), 'utf8');
const src = (p: string) => readFileSync(join(__dirname, p), 'utf8');

describe('green Start call buttons', () => {
  it('defines one shared token set', () => {
    for (const t of ['--call-start-bg: #15803d', '--call-start-bg-hover: #166534', '--call-start-bg-active: #14532d', '--call-start-fg: #fff']) expect(css).toContain(t);
  });
  it('never paints disabled buttons or the red active (hang-up) state green', () => {
    const rules = css.split('\n').filter(l => l.includes('background: var(--call-start-bg'));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) { expect(rule).toContain(':not(:disabled)'); expect(rule).toContain(':not([data-active="true"])'); }
  });
  it.each([
    ['desktop/DashboardCall.tsx', 'dashboard-call-start call-start'],
    ['desktop/DesktopApp.tsx', 'composer-call call-start'],
    ['desktop/commander/CommanderCluster.tsx', 'commander-header-call call-start'],
    ['desktop/commander/ManagerFirstComposer.tsx', 'className="call-start"'],
    ['mobile/CompanionCall.tsx', 'className="call-start"'],
  ])('%s marks its start button', (file, marker) => { expect(src(file)).toContain(marker); });
});
