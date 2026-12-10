import { beforeEach, expect, it } from 'vitest';
import { clampThreadsPerProject, readShowHidden, readThreadsPerProject, SHOW_HIDDEN_KEY, THREADS_PER_PROJECT_KEY, writeShowHidden, writeThreadsPerProject } from './home-options';

beforeEach(() => localStorage.clear());

it('defaults to 3 threads and hidden projects off', () => {
  expect(readThreadsPerProject()).toBe(3);
  expect(readShowHidden()).toBe(false);
});
it('round-trips valid values and rejects bad ones', () => {
  writeThreadsPerProject(0); expect(readThreadsPerProject()).toBe(0);
  writeThreadsPerProject(10); expect(readThreadsPerProject()).toBe(10);
  writeShowHidden(true); expect(readShowHidden()).toBe(true);
  for (const bad of ['11', '-1', '2.5', '"x"', 'nope', 'null']) { localStorage.setItem(THREADS_PER_PROJECT_KEY, bad); expect(readThreadsPerProject()).toBe(3); }
  localStorage.setItem(SHOW_HIDDEN_KEY, '"yes"'); expect(readShowHidden()).toBe(false);
  expect(clampThreadsPerProject(99)).toBe(3);
});
