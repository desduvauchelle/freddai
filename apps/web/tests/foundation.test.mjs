import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseDownloadUrl } from '../src/lib/download.ts';
import { resolveTheme, isThemePreference } from '../src/lib/theme.ts';

const base = process.env.WEB_TEST_URL;
test('download only enables an HTTPS release without embedded credentials', () => {
  for (const value of [undefined, '', '/download.dmg', 'javascript:alert(1)', 'http://example.com/app.dmg', 'https://user:secret@example.com/app.dmg']) {
    assert.equal(releaseDownloadUrl(value), null);
  }
  assert.equal(releaseDownloadUrl('https://example.com/app.dmg'), 'https://example.com/app.dmg');
});
test('system theme follows OS while an explicit choice wins', () => {
  assert.equal(resolveTheme('auto', true), 'dark');
  assert.equal(resolveTheme('auto', false), 'light');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(isThemePreference('invalid'), false);
});
test('production home serves HTML without a redirect loop', { skip: !base }, async () => {
  const res = await fetch(base, { redirect: 'manual' });
  assert.equal(res.status, 200);
  const html=await res.text();
  assert.match(html,/Freddai is free/i);
  assert.match(html,/Every AI was/);
  assert.match(html,/So I built it/);
  assert.match(html,/Claude Code or Codex/);
  assert.match(html,/Download free/);
  assert.doesNotMatch(html,/checkout|annual billing|pricing page|\$200/i);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});
test('home names Claude and Codex: subhead, Works with logo row, trademark footer', { skip: !base }, async () => {
  const html = await (await fetch(base)).text();
  assert.match(html, /Freddai is a free app for your Mac that runs your Claude Code and Codex agents in one place, and keeps track of the work\./);
  assert.match(html, /I pay for Claude\. I pay for ChatGPT\. I give their coding agents real work\. Somehow, I became their assistant: checking if they’re done, asking for proof, explaining the project again\. So I built this\./);
  assert.match(html, /What Freddai is/);
  assert.match(html, /It runs the agents you already pay for\./);
  assert.match(html, /Eight things it fixes/);
  assert.match(html, /Every month, a different AI is “the best”\./);
  assert.match(html, /I hate being locked into one company’s system\./);
  assert.match(html, /macOS 14 or later\. Needs Screen Recording and Accessibility permission\./);
  assert.doesNotMatch(html, /Seven (demos|things)/);
  for (const label of ['The situation', 'What went wrong', 'With Freddai'])
    assert.equal(html.split('>' + label + '<').length - 1, 8, label + ' appears eight times');
  assert.doesNotMatch(html, /I wanted an AI assistant/);
  const row = html.slice(html.indexOf('class="workswith"'), html.indexOf('class="account"'));
  assert.match(row, /Works with/);
  assert.match(row, /<img[^>]*alt="Claude Code"/);
  assert.match(row, /<img[^>]*alt="Codex"/);
  assert.match(row, /claude-code-logo-slate\.svg/);
  assert.match(row, /codex-lockup-black\.svg/);
  assert.match(html, /I run several agents at once\. One in Claude Code, another in Codex\./);
  assert.match(html, /Claude and Claude Code are trademarks of Anthropic\. ChatGPT and Codex are trademarks of OpenAI\. Freddai is an independent app, not affiliated with or endorsed by either\./);
  assert.doesNotMatch(html, /Freddai (runs|includes|provides) ChatGPT/i);
  for (const f of ['claude-code-logo-slate', 'codex-lockup-black']) {
    assert.equal((await fetch(`${base}/brand/third-party/${f}.svg`)).status, 200);
  }
});
test('default locale redirects to canonical home and unknown pages remain 404', { skip: !base }, async () => {
  const res = await fetch(`${base}/en`, { redirect: 'manual' });
  assert.equal(res.status, 301);
  assert.equal(new URL(res.headers.get('location'), base).pathname, '/');
  assert.equal((await fetch(`${base}/not-a-page`)).status, 404);
});
test('SDK reports the blog routes and returns published posts only', { skip: !base }, async () => {
  const status = await (await fetch(`${base}/api/rs/sdk-status`)).json();
  assert.ok(status.disabled || status.sdkVersion);
  assert.equal(status.structuralLinks, true);
  const posts=await (await fetch(`${base}/api/rs/content?type=blog`)).json();
  assert.ok(Array.isArray(posts) && posts.every(post=>post.status==="published"));
  if(status.disabled) assert.deepEqual(posts,[]);
});
test('SDK API rejects cross-origin requests', { skip: !base }, async () => {
  const res = await fetch(`${base}/api/rs/sdk-status`, { headers: { origin: 'https://other.example' } });
  assert.equal(res.status, 403);
});

test('search discovery uses the site origin and published article paths', {skip:!base},async()=>{
  const origin='https://freddai.ai-juicing.com';
  const sitemap=await (await fetch(base+'/sitemap.xml')).text();
  assert.ok(sitemap.includes('<loc>'+origin+'/blog</loc>'));
  assert.ok((await (await fetch(base+'/robots.txt')).text()).includes(origin+'/sitemap.xml'));
  assert.equal((await fetch(base+'/api/rs/crm')).status,404);
  const slug=process.env.WEB_UNPUBLISHED_SLUG;
  if(slug){
    assert.equal((await fetch(base+'/blog/'+encodeURIComponent(slug))).status,404);
    assert.equal(await (await fetch(base+'/api/rs/content?type=blog&slug='+encodeURIComponent(slug))).json(),null);
    assert.ok(!sitemap.includes('/blog/'+slug+'</loc>'));
  }
});

test('Lucy article paths retain date segments across list, canonical and sitemap', { skip: !base }, async () => {
  const posts = await (await fetch(base + '/api/rs/content?type=blog&locale=en')).json();
  const list = await (await fetch(base + '/blog')).text();
  const sitemap = await (await fetch(base + '/sitemap.xml')).text();
  if (process.env.WEB_REQUIRE_DATED_POST) {
    assert.ok(posts.some(post => /^\d{4}\/\d{2}\//.test(post.urlPath)));
  }
  for (const post of posts.slice(0, 3)) {
    const path = '/blog/' + (post.urlPath || post.slug).split('/').map(encodeURIComponent).join('/');
    const canonical = 'https://freddai.ai-juicing.com' + path;
    assert.ok(list.includes('href="' + path + '"'));
    assert.ok(sitemap.includes('<loc>' + canonical + '</loc>'));
    const article = await fetch(base + path, { redirect: 'manual' });
    assert.equal(article.status, 200);
    const html = await article.text();
    assert.ok(html.includes('rel="canonical" href="' + canonical + '"'));
    assert.ok(html.includes('BlogPosting'));
    if (post.urlPath && post.urlPath !== post.slug) {
      const alias = await fetch(base + '/blog/' + encodeURIComponent(post.slug), { redirect: 'manual' });
      assert.equal(alias.status, 308);
      assert.equal(new URL(alias.headers.get('location'), base).pathname, path);
    }
  }
});

test('every blog article closes with one download CTA; the blog index has none', { skip: !base }, async () => {
  const posts = await (await fetch(base + '/api/rs/content?type=blog&locale=en')).json();
  assert.ok(posts.length > 0, 'needs at least one published post');
  const post = posts[0];
  const path = '/blog/' + (post.urlPath || post.slug).split('/').map(encodeURIComponent).join('/');
  const html = await (await fetch(base + path)).text();
  assert.equal(html.split('<aside class="bcta"').length - 1, 1);
  const cta = html.slice(html.indexOf('<aside class="bcta"'), html.indexOf('</aside>', html.indexOf('<aside class="bcta"')));
  assert.match(cta, /aria-labelledby="bcta-title"/);
  assert.match(cta, /<h2 id="bcta-title">/);
  assert.match(cta, /href="\/#download"/);
  assert.match(cta, /href="https:\/\/github\.com\/desduvauchelle\/freddai"/);
  assert.match(cta, /Freddai is free/);
  assert.match(cta, /Provider fees and usage limits still apply\./);
  const list = await (await fetch(base + '/blog')).text();
  assert.ok(!list.includes('class="bcta"'));
});
