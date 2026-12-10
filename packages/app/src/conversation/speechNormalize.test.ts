import { describe, expect, it } from "vitest";
import { normalizeForSpeech as n } from "./speechNormalize";

describe("normalizeForSpeech", () => {
  it("reads bare urls as link", () => {
    expect(n("See https://example.com/a/b?x=1 and www.example.org for more.")).toBe("See link and link for more.");
  });
  it("reads uuids, hashes and long ids as an ID", () => {
    expect(n("Run 3f2a9c1e-7b4d-4e2a-9c1e-0a1b2c3d4e5f failed.")).toBe("Run an ID failed.");
    expect(n("Commit 9fceb02d0ae598e95dc970b74767f19372d61af8 landed.")).toBe("Commit an ID landed.");
    expect(n(`Token ${"sk_" + "live_"}4eC39HqLyjWDarjtT1zdp7dc ok`)).toBe("Token an ID ok");
    expect(n("id 0xDEADBEEF1234 here")).toBe("id an ID here");
  });
  it("leaves ordinary long words, plain numbers and versions alone", () => {
    expect(n("Internationalization of 123456789012 rows in v2.1.0 and 1.0.0-rc.1")).toBe("Internationalization of 123456789012 rows in v2.1.0 and 1.0.0-rc.1");
  });
  it("reads file paths as just the file name", () => {
    expect(n("Edit /Users/me/app/src/main.ts now.")).toBe("Edit main.ts now.");
    expect(n("Open src/conversation/readAloud.ts, then ./lib/x.js.")).toBe("Open readAloud.ts, then x.js.");
    expect(n("Look in ~/Documents/project/.")).toBe("Look in project.");
    expect(n("Edit app.ts or a/b.")).toBe("Edit app.ts or a/b.");
  });
  it("keeps dates, ratios and and/or intact", () => {
    expect(n("On 2024/12/09 at 24/7 and/or 1/2 cup")).toBe("On 2024/12/09 at 24/7 and/or 1/2 cup");
  });
  it("expands e.g. and i.e.", () => {
    expect(n("Use tools, e.g. hammers, i.e. things.")).toBe("Use tools, for example hammers, that is things.");
    expect(n("E.g., this. I.e. that.")).toBe("For example, this. That is that.");
  });
  it("leaves money and sizes intact", () => {
    expect(n("It costs $1,200 and 3.5 GB.")).toBe("It costs $1,200 and 3.5 GB.");
  });
  it("drops emoji and reads arrows as to", () => {
    expect(n("Done ✅ 🎉 build → deploy")).toBe("Done build to deploy");
    expect(n("a→b")).toBe("a to b");
  });
});
