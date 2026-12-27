import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

/** The iPhone Master Chief sheet (2026-12-23): a to-do's whole prompt was squeezed into a column beside the project and time, and the last rows sat under the native composer. */
describe("Board in the phone sheet", () => {
  it("has no hand-rolled Board row left: rows are the shared thread card", () => {
    for (const path of ["./commander-mobile.css", "../../desktop/commander/commander.css"]) expect(css(path), path).not.toMatch(/\.chief-row(?!s)/);
    for (const path of ["../../desktop/manager/BoardTab.tsx", "./CommanderChrome.tsx", "../../desktop/commander/CommanderTools.tsx"]) expect(css(path), path).not.toMatch(/chief-row(?!s)/);
    expect(css("../../desktop/manager/BoardTab.tsx")).toContain("ThreadCardView");
  });

  it("lets the nested panel scroll, and ends its scroll area above the native composer and the strip over it", () => {
    const lines = css("./commander-mobile.css").split("\n");
    // Without min-height: 0 the nested sheet grows to its content and the body inside never scrolls.
    expect(lines.find(line => line.startsWith(".companion-sheet-root[data-nested] > .companion-sheet {"))).toMatch(/[{ ]min-height: 0;/);
    const rule = lines.find(line => line.startsWith("html[data-native-footer] .companion-sheet-root[data-nested] .companion-sheet-body"));
    expect(rule).toBeTruthy();
    expect(rule).toMatch(/padding-bottom:\s*max\([^;]*var\(--native-footer-inset, 0px\) \+ var\(--compose-area-height, 0px\)\)\)/);
    expect(rule).toMatch(/scroll-padding-bottom:/);
  });

  it("keeps the stacked card's title full width and its touch targets at 44px", () => {
    const card = css("../../conversation/ThreadCard.css"), phone = css("./commander-mobile.css");
    expect(card).toMatch(/\.thread-card-wrap\[data-stacked\] \.thread-card-text > strong \{[^}]*-webkit-line-clamp: 2/);
    expect(phone).toMatch(/\.companion-commander-panel \.thread-card-action \{ width: 44px; height: 44px; \}/);
    expect(phone).toMatch(/\.companion-commander-panel \.thread-card-more \{ min-height: 44px;/);
  });
});
