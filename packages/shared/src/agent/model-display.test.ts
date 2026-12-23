import { expect, it } from 'vitest';
import { displayModelName, hasNoLevels, noLevelModelLabel, sameAsProvider } from './model-display';
import { agentDisplayName } from './types';

it('shortens registry ids but keeps the tag', () => {
  expect(displayModelName('hf.co/LiquidAI/LFM2-1.2B-Tool-GGUF:Q4_K_M')).toBe('LFM2-1.2B-Tool:Q4_K_M');
  expect(displayModelName('gemma4:12b-mlx')).toBe('gemma4:12b-mlx');
  expect(displayModelName('library/qwen3')).toBe('library/qwen3');
  expect(displayModelName('registry.example/org/model-GGUF')).toBe('model');
});
it('compares account and provider ignoring case and whitespace', () => {
  expect(sameAsProvider('Ollama', 'Ollama')).toBe(true);
  expect(sameAsProvider(' ollama ', 'Ollama')).toBe(true);
  expect(sameAsProvider('Personal', 'Claude')).toBe(false);
});
it('agentDisplayName drops only a duplicate account name', () => {
  expect(agentDisplayName({ provider: 'ollama', name: 'Ollama' })).toBe('Ollama');
  expect(agentDisplayName({ provider: 'ollama', name: 'Studio' })).toBe('Ollama · Studio');
  expect(agentDisplayName({ provider: 'claude', name: 'Personal' })).toBe('Claude · Personal');
});
it('only Ollama has no levels', () => {
  expect(hasNoLevels('ollama')).toBe(true);
  expect(hasNoLevels('claude')).toBe(false);
});
it('no-level label: hand-picked, level alias with and without a dispatched model', () => {
  expect(noLevelModelLabel('gemma4:12b-mlx', false, null, 'Choose model')).toBe('gemma4:12b-mlx');
  expect(noLevelModelLabel('gemma4:12b-mlx', false, 'other', 'Choose model')).toBe('gemma4:12b-mlx');
  expect(noLevelModelLabel('freddai-level:fast', true, 'hf.co/LiquidAI/LFM2-1.2B-Tool-GGUF:Q4_K_M', 'Choose model')).toBe('LFM2-1.2B-Tool:Q4_K_M');
  expect(noLevelModelLabel('freddai-level:fast', true, null, 'Choose model')).toBe('Choose model');
});
