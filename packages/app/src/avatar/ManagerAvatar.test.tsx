// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ManagerAvatar } from "./ManagerAvatar";

afterEach(cleanup);
const styleOf = () => screen.getByRole("img", { name: "Demo avatar" }).closest("[data-style]")?.getAttribute("data-style");

describe("ManagerAvatar", () => {
  it("renders the project letter by default and for missing/unknown styles", () => {
    const { rerender } = render(<ManagerAvatar name="Demo" color="#336699" />);
    expect(styleOf()).toBe("letter");
    expect(screen.getByRole("img", { name: "Demo avatar" }).textContent).toBe("D");
    rerender(<ManagerAvatar name="Demo" avatar={null} />);
    expect(styleOf()).toBe("letter");
    rerender(<ManagerAvatar name="Demo" avatar={{ style: "rive" as never }} />);
    expect(styleOf()).toBe("letter");
  });
  it("renders the pixel sprite, falling back to rust for an unknown fur", () => {
    render(<ManagerAvatar name="Demo" avatar={{ style: "pixel", fur: "nope" }} size={48} />);
    expect(styleOf()).toBe("pixel");
    const el = screen.getByRole("img", { name: "Demo avatar" });
    expect(el.style.backgroundSize).toBe("384px");
    expect(el.style.imageRendering).toBe("pixelated");
  });
  it("renders the soft SVG for a shape and colour, with defaults for unknown values", () => {
    const { container } = render(<ManagerAvatar name="Demo" avatar={{ style: "soft", shape: "bloom", color: "rose" }} />);
    expect(styleOf()).toBe("soft");
    expect(container.querySelectorAll("svg path").length).toBeGreaterThan(5);
    expect(container.innerHTML).toContain("#e6c2ce");
    cleanup();
    const bad = render(<ManagerAvatar name="Demo" avatar={{ style: "soft", shape: "zzz", color: "zzz" }} />);
    expect(bad.container.innerHTML).toContain("#b1dcf2");
  });
});
