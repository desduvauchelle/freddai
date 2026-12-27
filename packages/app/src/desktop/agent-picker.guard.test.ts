// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

const root = join(__dirname, '..');
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? sources(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []);
const using = (pattern: RegExp) => sources(root).filter(file => pattern.test(readFileSync(file, 'utf8'))).map(file => relative(root, file)).sort();

/** One agent/model picker, `ComposerAgentPicker`, on every surface: composer, voice call, dashboards, native buttons. `mobile/native-home.ts` only names the chosen model. */
it('only the shared picker lists models to choose from', () => {
  expect(using(/\badvancedModelChoices\(/)).toEqual(['desktop/ComposerAgentPicker.tsx', 'desktop/agent-selection.ts', 'mobile/native-home.ts']);
});
it('no surface asks for its own variant of the picker or a native sheet of models', () => {
  expect(using(/<ComposerAgentPicker[^>]*\binCall\b/)).toEqual([]);
  expect(using(/\b(pickAgentSelection|chooseSelection|chooseAssistantSettings)\(/)).toEqual([]);
});
