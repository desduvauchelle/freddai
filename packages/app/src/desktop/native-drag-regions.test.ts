import { afterEach, expect, it } from 'vitest';
import { collectDragGeometry } from './native-drag-regions';

const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
const place = (el: Element, r: DOMRect) => { el.getBoundingClientRect = () => r; };

afterEach(() => { document.body.innerHTML = ''; });

it('collects drag regions and interactive holes, skipping data-tauri-drag-region=false', () => {
  document.body.innerHTML = `<header id="bar" data-tauri-drag-region><button id="b">x</button><span id="f" data-tauri-drag-region="false"></span><div id="n" data-no-drag></div></header>`;
  place(document.getElementById('bar')!, rect(0, 0, 400, 40));
  place(document.getElementById('b')!, rect(10, 5, 30, 30));
  place(document.getElementById('f')!, rect(100, 0, 10, 10));
  place(document.getElementById('n')!, rect(200, 0, 50, 40));
  const g = collectDragGeometry();
  expect(g.regions).toEqual([{ x: 0, y: 0, w: 400, h: 40 }]);
  expect(g.holes).toEqual([{ x: 10, y: 5, w: 30, h: 30 }, { x: 200, y: 0, w: 50, h: 40 }]);
});

it('returns nothing when no region is visible', () => {
  document.body.innerHTML = `<div data-tauri-drag-region></div><button>x</button>`;
  expect(collectDragGeometry()).toEqual({ regions: [], holes: [] });
});
