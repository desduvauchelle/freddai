// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
/** The text of every `@media (prefers-reduced-motion: reduce)` block (one level of nesting is enough for these files). */
function reducedBlocks(source: string): string[] {
  const out: string[] = []; const marker = '@media (prefers-reduced-motion: reduce)';
  for (let at = source.indexOf(marker); at >= 0; at = source.indexOf(marker, at + 1)) {
    let depth = 0, i = source.indexOf('{', at);
    const start = i;
    for (; i < source.length; i++) { if (source[i] === '{') depth++; else if (source[i] === '}' && --depth === 0) break; }
    out.push(source.slice(start + 1, i));
  }
  return out;
}

describe('Reduce Motion coverage', () => {
  it('only real screen changes fade; data-nav="none" (thread sheet open) stays still', () => {
    const reduced = reducedBlocks(css('mobile/mobile.css')).join('\n');
    expect(reduced).not.toMatch(/\.companion-body-wrap\[data-nav\]\[data-nav-tick/);
    expect(reduced).toMatch(/\[data-nav="forward"\], \[data-nav="back"\]/);
    expect(reduced).toMatch(/\[data-nav="none"\] \{ animation: none/);
  });
  it('the running thread-chip dot stops pulsing', () => {
    expect(reducedBlocks(css('conversation/ThreadCard.css')).join('\n')).toMatch(/\.thread-chip\[data-status="running"\] \.thread-chip-dot \{ animation: none/);
  });
  it('bubble entry, card expansion and the approval settle have no motion', () => {
    const source = css('conversation/ThreadTranscript.css'), reduced = reducedBlocks(source).join('\n');
    expect(reduced).toMatch(/\.transcript-enter \{ animation: none/);
    expect(reduced).toMatch(/::details-content \{ transition: none/);
    expect(reduced).toMatch(/approval-card:has/);
    expect(reduced).toMatch(/quote-block-region/);
  });
  it('the skeleton pulse only runs when motion is allowed', () => {
    const source = css('mobile/transcript-skeleton.css');
    expect(source).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{ \.transcript-skeleton-rows > i \{ animation/);
    expect(source.replace(/@media[^{]+\{[^}]*\{[^}]*\}\s*\}/g, '')).not.toMatch(/animation:/);
  });
  it('animates only transform and opacity for bubbles', () => {
    expect(css('conversation/ThreadTranscript.css')).toMatch(/@keyframes transcript-bubble-in \{ from \{ opacity: 0; transform: translateY\(8px\); \} to \{ opacity: 1; transform: none; \} \}/);
  });
  it('--surface-enter and --surface-ease are defined', () => {
    expect(css('mobile/mobile.css')).toMatch(/--surface-enter: 380ms; --surface-ease:/);
  });
});
