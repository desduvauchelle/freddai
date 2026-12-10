import { describe, expect, it } from "vitest";
import { FUR_ORDER, FUR_PRESETS, defaultFurFor, isFur, recolorPixels } from "./fur";
import { defaultSoftColorFor } from "./soft";

describe("recolorPixels", () => {
  it("swaps exactly the three fur colours, leaves other and transparent pixels alone", () => {
    const px = new Uint8ClampedArray([181, 98, 58, 255, 143, 74, 43, 255, 74, 46, 34, 255, 10, 20, 30, 255, 181, 98, 58, 0]);
    recolorPixels(px, "midnight");
    const p = FUR_PRESETS.midnight;
    expect([...px.slice(0, 4)]).toEqual([...p.body, 255]);
    expect([...px.slice(4, 8)]).toEqual([...p.shade, 255]);
    expect([...px.slice(8, 12)]).toEqual([...p.dark, 255]);
    expect([...px.slice(12, 16)]).toEqual([10, 20, 30, 255]);
    expect([...px.slice(16, 20)]).toEqual([181, 98, 58, 0]);
  });
  it("rust is the identity and the preset list is the five known furs", () => {
    const px = new Uint8ClampedArray([181, 98, 58, 255]);
    recolorPixels(px, "rust");
    expect([...px]).toEqual([181, 98, 58, 255]);
    expect(FUR_ORDER).toEqual(["rust", "golden", "ash", "cocoa", "midnight"]);
    expect(isFur("cocoa") && !isFur("neon") && !isFur(undefined) && !isFur("toString")).toBe(true);
  });
});

describe("default colour from the project colour", () => {
  it("picks the nearest fur and soft colour, with a fixed fallback for non-hex colours", () => {
    expect(defaultFurFor("#e0803c")).toBe("golden");
    expect(defaultFurFor("#b5623a")).toBe("rust");
    expect(defaultFurFor("#464e78")).toBe("midnight");
    expect(defaultFurFor("#fa3")).toBe("golden");
    expect(defaultFurFor("var(--muted-foreground)")).toBe("rust");
    expect(defaultSoftColorFor("#b1dcf2")).toBe("sky");
    expect(defaultSoftColorFor("#e6c2ce")).toBe("rose");
    expect(defaultSoftColorFor("#336699")).toBe("sky");
    expect(defaultSoftColorFor("#e0803c")).toBe("peach");
    expect(defaultSoftColorFor(null)).toBe("sky");
  });
});
