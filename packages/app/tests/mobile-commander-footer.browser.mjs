import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({
  headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined, args: ['--use-fake-device-for-media-stream'],
});
const url = `${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fileURLToPath(new URL('./fixtures/commander-footer.html', import.meta.url))}`;

try {
  for (const width of [320, 390, 440, 768]) {
    const height = width === 440 ? 956 : 844;
    const page = await browser.newPage({
      viewport: { width, height }, colorScheme: 'dark', reducedMotion: 'reduce',
      isMobile: true, hasTouch: true, permissions: ['microphone'],
    });
    await page.addInitScript(() => {
      // Keep the real capture controller in its hearing phase using a deterministic meter.
      AnalyserNode.prototype.getFloatTimeDomainData = samples => samples.fill(0.05);
    });
    await page.goto(url);
    await page.getByRole('button', { name: 'Master Chief', exact: true }).click();
    const status = page.locator('.companion-activity');
    const viewport = page.locator('.companion-body [data-slot="scroll-area-viewport"]');
    const delegation = status.locator('summary');
    const stop = status.getByRole('button', { name: 'Stop current turn and pause queue' });
    const queue = page.getByRole('region', { name: 'Message queue' });
    const voice = page.getByRole('region', { name: 'Voice call' });
    const reply = page.getByRole('textbox', { name: 'Reply', exact: true });
    const send = page.getByRole('button', { name: 'Queue message', exact: true });

    await page.getByText('Working…', { exact: true }).waitFor();
    assert.equal(await delegation.getAttribute('aria-label'), 'Delegated threads · 1 running');
    await page.getByRole('button', { name: 'Start call' }).click();
    await voice.getByText('Hearing you', { exact: true }).waitFor();
    await queue.getByText('Hey, can you check the latest thread?').waitFor();
    const statusBox = await status.boundingBox();
    const transcriptBox = await viewport.boundingBox();
    const voiceBox = await voice.boundingBox();
    const waveBox = await voice.getByRole('img', { name: 'Microphone waveform' }).boundingBox();
    const queueBox = await queue.boundingBox();
    const composerBox = await page.locator('.companion-composer').boundingBox();
    assert.ok(transcriptBox.height > height * 0.65, `transcript has room at ${width}px`);
    assert.ok(statusBox.height <= 46 && voiceBox.height <= 48 && queueBox.height <= 48, JSON.stringify({ statusBox, voiceBox, queueBox }));
    assert.ok(waveBox.y >= voiceBox.y && waveBox.y + waveBox.height <= voiceBox.y + voiceBox.height);
    assert.ok(voiceBox.y >= statusBox.y + statusBox.height && queueBox.y >= voiceBox.y + voiceBox.height);
    assert.ok(composerBox.y >= queueBox.y + queueBox.height && composerBox.y - queueBox.y - queueBox.height <= 6);
    assert.equal(await page.getByRole('button', { name: 'Stop current turn and pause queue' }).count(), 1);
    for (const button of [stop, delegation, voice.getByRole('button', { name: 'End call' }), ...await queue.getByRole('button').all()]) {
      const box = await button.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.width >= 44 && box.height >= 44, JSON.stringify(box));
    }
    if (width === 440) await page.screenshot({ path: '/tmp/freddai-commander-after.png' });

    await delegation.click();
    await page.getByRole('button', { name: 'Review the draft', exact: true }).waitFor();
    assert.equal((await status.boundingBox()).height, statusBox.height);
    await delegation.click();
    await status.getByRole('button', { name: 'Pin thread' }).click();
    await status.getByRole('button', { name: 'Unpin thread' }).waitFor();

    await reply.fill('Keep this draft while I pause the call.');
    await page.setViewportSize({ width, height: 400 });
    await page.waitForFunction(() => {
      const panel = document.querySelector('.companion');
      return panel?.getBoundingClientRect().height <= 400;
    });
    assert.ok(await send.isEnabled());
    const keyboardSend = await send.boundingBox();
    assert.ok(keyboardSend.y + keyboardSend.height <= 400, JSON.stringify(keyboardSend));
    assert.ok((await viewport.boundingBox()).height >= 120);
    if (width === 440) await page.screenshot({ path: '/tmp/freddai-commander-composing.png' });
    await voice.getByRole('button', { name: 'Pause listening' }).click();
    await voice.getByText('Listening paused', { exact: true }).waitFor();
    await voice.getByRole('button', { name: 'Resume listening' }).click();
    await voice.getByText('Hearing you', { exact: true }).waitFor();
    await voice.getByRole('button', { name: 'End call' }).click();
    await voice.waitFor({ state: 'hidden' });
    assert.equal(await reply.inputValue(), 'Keep this draft while I pause the call.');

    await queue.getByRole('button', { name: 'Edit queued message', exact: true }).click();
    await queue.getByRole('textbox').fill('Updated queued message');
    await queue.getByRole('button', { name: 'Save queued message' }).click();
    await queue.getByText('Updated queued message', { exact: true }).waitFor();
    const queueAction = width === 320 ? 'Delete queued message: Updated queued message' : 'Steer instead';
    await queue.getByRole('button', { name: queueAction, exact: true }).click();
    await queue.waitFor({ state: 'hidden' });
    await stop.click();
    await status.getByText('Interrupted', { exact: true }).waitFor();
    await page.close();
  }
  const idle = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true });
  await idle.goto(`${url}?idle`);
  await idle.getByRole('button', { name: 'Master Chief', exact: true }).click();
  await idle.getByText('Completed', { exact: true }).waitFor();
  assert.equal(await idle.locator('.companion-call, .message-queue, .commander-subthreads').count(), 0);
  const send = idle.getByRole('button', { name: 'Send reply' });
  assert.ok(await send.isDisabled());
  await idle.getByRole('textbox', { name: 'Reply', exact: true }).fill('Ordinary draft');
  assert.ok(await send.isEnabled());
  console.log('PASS Commander footer at 320, 390, 440 and 768px. Combined hearing, run, delegation and queue; keyboard-sized viewport; pause and resume listening, hangup, queue edit/steer/delete, pin, stop and idle compose.');
} finally {
  await browser.close();
}
