import { expect, it, vi } from 'vitest';
vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: {} }));
import { pillPosition, PILL_SIZE } from './pillWindow';
it('keeps Stop inside a full-screen selection and on a left-hand display', () => {
  for (const x of [0, -1920]) {
    const p = pillPosition({ x, y: 0, width: 1920, height: 1080, scale: 2 });
    expect(p.x).toBeGreaterThanOrEqual(x);
    expect(p.x + PILL_SIZE.width).toBeLessThanOrEqual(x + 1920);
    expect(p.y).toBeGreaterThanOrEqual(0);
    expect(p.y + PILL_SIZE.height).toBeLessThanOrEqual(1080);
  }
});
