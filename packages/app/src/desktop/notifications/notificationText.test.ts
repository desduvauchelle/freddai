import { describe, expect, it } from "vitest";
import { notificationBody, notificationTextFromMarkdown, notificationTitle } from "./notificationText";

describe("notificationTextFromMarkdown", () => {
  it("uses the bold TLDR section with bullets and ignores the rest", () => {
    const md = "**TLDR**\n- Fixed the **crash** on launch\n- Added `retry` logic\n\nDetails below.\n\n## Details\nLots of text";
    expect(notificationTextFromMarkdown(md).body).toBe("• Fixed the crash on launch\n• Added retry logic");
  });
  it("handles TLDR: inline and heading forms", () => {
    expect(notificationBody("TLDR: all good")).toBe("all good");
    expect(notificationBody("## TLDR\nShipped it.\n\n## More\nx")).toBe("Shipped it.");
    expect(notificationBody("**TLDR:** Shipped it.")).toBe("Shipped it.");
  });
  it("returns plain text unchanged", () => {
    expect(notificationBody("Just a normal reply.")).toBe("Just a normal reply.");
  });
  it("surfaces thread-card status and drops card fields", () => {
    const md = "**TLDR**\n- Notifications now show plain text\n\nMore detail.\n\n---\n**STATUS: DONE**\n\n**ASK**\n- Started → now\n\n**PROOF**\n- tests passed";
    const r = notificationTextFromMarkdown(md);
    expect(r.status).toBe("Done");
    expect(r.body).toBe("Done · • Notifications now show plain text");
    expect(r.body).not.toMatch(/ASK|PROOF|\*\*/);
  });
  it("maps multi-word statuses", () => {
    expect(notificationBody("Hi\n\n---\n**STATUS: NEEDS YOUR CHECK**")).toBe("Needs your check · Hi");
  });
  it("strips links, images, code fences, quotes, rules", () => {
    const md = "> quoted *text*\n\nSee [the docs](https://x.y) ![img](a.png)\n\n```ts\nconst a = 1;\n```\n\n---\n1. one\n2. two";
    expect(notificationBody(md)).toBe("quoted text\nSee the docs\n• one\n• two");
  });
  it("truncates at a word boundary", () => {
    const body = notificationBody("word ".repeat(100), 50);
    expect(body.length).toBeLessThanOrEqual(50);
    expect(body.endsWith("…")).toBe(true);
    expect(body).not.toMatch(/wor…$/);
  });
  it("uses first paragraphs when there is no TLDR", () => {
    expect(notificationBody("# Title\n\nFirst para.\n\nSecond para.")).toBe("Title\nFirst para.\nSecond para.");
  });
});

describe("notificationTitle", () => {
  it("strips markdown and falls back", () => {
    expect(notificationTitle("**Fix** `bug`")).toBe("Fix bug");
    expect(notificationTitle("  ")).toBe("Thread");
  });
});

it("leaves the card's request line out of the notification", () => {
  expect(notificationBody("Fixed the footer.\n\n---\n\n**REQUEST:** Repair it please.\n\n**STATUS: DONE**\n\n**RESULT:** Fixed.")).toBe("Done · Fixed the footer.");
});
