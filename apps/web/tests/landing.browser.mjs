import assert from "node:assert/strict";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const url = process.env.WEB_TEST_URL || "http://127.0.0.1:3000";
try {
  for (const theme of ["light", "dark"])
    for (const width of [375, 768, 1440]) {
      const page = await browser.newPage({
        viewport: { width, height: 1000 },
        colorScheme: theme,
      });
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(url);
      await page.locator("h1").waitFor();
      await page
        .locator("main img")
        .evaluateAll((imgs) => imgs.forEach((i) => (i.loading = "eager")));
      await page.waitForTimeout(1000);
      assert.equal(await page.locator("h1").count(), 1);
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        "no page overflow",
      );
      assert.ok(
        await page
          .locator("main img")
          .evaluateAll((imgs) =>
            imgs.every((i) => i.complete && i.naturalWidth > 0),
          ),
        "images load",
      );
      await page.locator("details").first().locator("summary").click();
      assert.ok(
        (await page.locator("details").first().getAttribute("open")) !== null,
      );
      await page
        .getByRole("link", { name: "Download free", exact: false })
        .first()
        .click();
      assert.equal(new URL(page.url()).hash, "#download");
      await page.screenshot({
        path: `/tmp/freddai-landing-${theme}-${width}.png`,
        fullPage: true,
      });
      assert.deepEqual(errors, []);
      console.log("PASS", theme, width);
      await page.close();
    }
} finally {
  await browser.close();
}

const demoBrowser = await chromium.launch({
  channel: "chrome",
  headless: true,
});
try {
  for (const width of [320, 375, 820, 1440]) {
    const page = await demoBrowser.newPage({
      viewport: { width, height: 850 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(4000);
    await page.goto(url, { waitUntil: "networkidle" });
    assert.ok(
      await page
        .locator(".runlinks .rundown")
        .first()
        .evaluate((el) => el.getBoundingClientRect().bottom < innerHeight),
    );
    assert.equal(await page.locator(".comparison").count(), 7);
    for (const item of await page.locator(".comparison").all()) {
      const past = item.locator(".past"),
        present = item.locator(".present");
      assert.equal(await past.isVisible(), true);
      assert.equal(await present.isVisible(), true);
      const before = await past.boundingBox(),
        after = await present.boundingBox();
      assert.ok(before.x < after.x);
      if (width <= 800) {
        assert.ok(before.width < after.width && before.y < after.y);
        assert.ok(before.y + before.height > after.y, "overlap");
        const content = await past.locator(".theater").boundingBox();
        assert.ok(
          content.y + content.height < after.y,
          "overlap clears the content",
        );
        assert.ok(await item.locator(".pairarrow").isVisible());
        if (width === 375) assert.ok(after.y + after.height - before.y < 812);
      } else {
        assert.equal(before.y, after.y);
        assert.ok(before.x + before.width <= after.x);
      }
      assert.ok(
        await item.evaluate((el) =>
          [...el.querySelectorAll(".half,.product,button")].every(
            (x) => x.scrollWidth <= x.clientWidth + 1,
          ),
        ),
        "panels and controls fit",
      );
      await item.locator(".rerun").click();
      assert.equal(await item.getAttribute("data-phase"), "2");
    }
    async function activate(selector, expected, check = selector) {
      const control = page.locator(selector);
      await control.focus();
      await page.keyboard.press("Space");
      await page.locator(check).filter({ hasText: expected }).waitFor();
    }
    await activate(
      "#listen .product button",
      "Message sent",
      "#listen .product",
    );
    await activate(".walkthrough button", "Add the date", ".walkthrough ol");
    await activate(
      ".threadlist button:first-child",
      "Rendering the last scene",
      ".threadnote",
    );
    await activate(".selected button", "Unpin");
    await activate(".steer", "Sent");
    assert.ok(
      await page
        .locator(".selected")
        .evaluate(
          (el) =>
            el.getBoundingClientRect().top <=
            el.parentElement.getBoundingClientRect().top + 1,
        ),
    );
    await activate(".agentdemo button", "Codex · I’ll", ".agentdemo");
    assert.match(
      await page.locator(".sharedtools").innerText(),
      /UI review.*MCP/s,
    );
    await activate(".actions button:first-child", "Pinned widget", ".sales");
    await activate(".actions button:last-child", "16", ".graph");
    await activate(".phonemock button", "Revising", ".laptop");
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    console.log(
      "PASS",
      width,
      "reduced motion, keyboard activation and seven demos",
    );
    await page.close();
  }
  for (const width of [390, 1440]) {
    const page = await demoBrowser.newPage({
      viewport: { width, height: 850 },
    });
    await page.goto(url, { waitUntil: "networkidle" });
    await page.locator("#show-and-tell .rerun").click();
    await page
      .locator('#show-and-tell[data-playing="true"][data-phase="0"]')
      .waitFor({ timeout: 900 });
    await page.locator("#show-and-tell .recording").waitFor();
    await page.locator('#show-and-tell[data-playing="false"]').waitFor();
    await page.locator("#agents .rerun").click();
    await page.locator('#agents[data-playing="true"]').waitFor();
    await page.locator('#agents[data-playing="false"]').waitFor();
    assert.match(
      await page.locator(".agentdemo button").innerText(),
      /Switch to Codex/,
    );
    console.log("PASS", width, "replay, manual agent selection");
    await page.close();
  }
} finally {
  await demoBrowser.close();
}
