// Re-run: node docs/motion-demo/record-tour.mjs
// 1) smoke test: clicks "Play tour", fails on console errors, saves 3 mid-animation screenshots
// 2) records the autoplay tour to tour.webm (+ tour.mp4 when ffmpeg is on PATH)
// Playwright is resolved from the local project, PLAYWRIGHT_MODULE, or the global @playwright/cli install.
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function loadPlaywright() {
  if (process.env.PLAYWRIGHT_MODULE) return require(process.env.PLAYWRIGHT_MODULE);
  for (const m of ['playwright', '@playwright/test']) { try { return require(m); } catch {} }
  // No local install: pick the newest copy on this machine (global npm or npx cache).
  // An old Playwright driving a newer cached Chromium records a short screencast frame (grey band).
  const dirs = [];
  try { const g = execSync('npm root -g', { encoding: 'utf8' }).trim(); dirs.push(path.join(g, 'playwright'), path.join(g, '@playwright/cli/node_modules/playwright')); } catch {}
  const npx = path.join(process.env.HOME || '', '.npm/_npx');
  if (fs.existsSync(npx)) for (const d of fs.readdirSync(npx)) dirs.push(path.join(npx, d, 'node_modules/playwright'));
  const found = dirs.filter(d => fs.existsSync(path.join(d, 'package.json')))
    .map(d => ({ d, v: JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).version }))
    .filter(x => !x.v.includes('alpha'))
    .sort((a, b) => b.v.localeCompare(a.v, undefined, { numeric: true }));
  if (!found.length) throw new Error('Playwright not found. npm i -D playwright, or set PLAYWRIGHT_MODULE=/path/to/node_modules/playwright');
  console.log('using playwright', found[0].v, found[0].d);
  return require(found[0].d);
}
const { chromium } = loadPlaywright();

const pageUrl = pathToFileURL(path.join(here, 'index.html')).href;
const shots = path.join(here, 'shots');
fs.mkdirSync(shots, { recursive: true });
const viewport = { width: 1280, height: 800 };

async function launch() {
  try { return await chromium.launch(); } catch (err) {
    // Version mismatch with the browser cache: fall back to any cached Chromium build.
    const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(process.env.HOME || '', 'Library/Caches/ms-playwright');
    const builds = fs.existsSync(cache) ? fs.readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)).sort().reverse() : [];
    for (const b of builds) {
      for (const rel of ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-linux/chrome', 'chrome-linux64/chrome']) {
        const exe = path.join(cache, b, rel);
        if (fs.existsSync(exe)) { console.log('using cached browser', exe); return chromium.launch({ executablePath: exe }); }
      }
    }
    throw err;
  }
}
const browser = await launch();

// ---------- 1. smoke test + screenshots
{
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(pageUrl);
  await page.click('#tour-btn');
  const waitMoment = name => page.waitForFunction(n => (window.__moments || []).includes(n), name, { timeout: 120000, polling: 'raf' });
  for (const [moment, file] of [['modal-open', '1-modal-open.png'], ['sparkles', '2-completion-sparkles.png'], ['confetti', '3-confetti.png']]) {
    await waitMoment(moment);
    await page.screenshot({ path: path.join(shots, file) });
    console.log('screenshot', file);
  }
  await page.waitForFunction(() => window.__tourDone === true, null, { timeout: 180000 });
  await ctx.close();
  console.log('console errors:', errors.length);
  errors.forEach(e => console.log('  ' + e));
  if (errors.length) { await browser.close(); process.exit(1); }
}

// ---------- 2. video
{
  const dir = path.join(here, '.video-tmp');
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = await browser.newContext({ viewport, recordVideo: { dir, size: viewport } });
  const page = await ctx.newPage();
  await page.goto(pageUrl + '?autoplay=1');
  await page.waitForFunction(() => window.__tourDone === true, null, { timeout: 180000 });
  await page.waitForTimeout(800);
  const video = page.video();
  await ctx.close();
  const webm = path.join(here, 'tour.webm');
  fs.copyFileSync(await video.path(), webm);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('video', webm);
  try {
    execSync('ffmpeg -version', { stdio: 'ignore' });
    const mp4 = path.join(here, 'tour.mp4');
    execSync(`ffmpeg -y -loglevel error -i "${webm}" -c:v libx264 -pix_fmt yuv420p -crf 20 -movflags +faststart "${mp4}"`);
    console.log('video', mp4);
  } catch { console.log('ffmpeg not available, skipped mp4'); }
}
await browser.close();
