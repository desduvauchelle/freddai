// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BrandIcon } from "./BrandIcon";
import { brandSlugForDomain, hostOf } from "./brand-domains";
import { BRAND_GLYPHS } from "./brand-glyphs";

afterEach(cleanup);

describe("brandSlugForDomain", () => {
  it.each([
    ["notifications@github.com", "github"], ["no-reply@mail.github.com", "github"], ["shipment-tracking@amazon.com", "amazon"], ["a@amazon.co.uk", "amazon"],
    ["noreply@vercel.com", "vercel"], ["x@mongodb.com", "mongodb"], ["noreply@robinhood.com", "robinhood"], ["a@email.apple.com", "apple"], ["a@accounts.google.com", "google"],
    ["a@slack.com", "slack"], ["a@microsoft.com", "microsoft"], ["a@stripe.com", "stripe"], ["a@linkedin.com", "linkedin"], ["a@facebookmail.com", "facebook"], ["a@meta.com", "meta"],
    ["a@uber.com", "uber"], ["a@lyft.com", "lyft"], ["a@notion.so", "notion"], ["a@figma.com", "figma"], ["a@linear.app", "linear"], ["a@squarespace.com", "squarespace"],
    ["a@ealerts.bankofamerica.com", "bankofamerica"], ["a@openai.com", "openai"], ["a@anthropic.com", "anthropic"], ["amazon.com", "amazon"], ["Bob <B@GitHub.com>", "github"],
  ])("%s -> %s", (input, slug) => { expect(brandSlugForDomain(input)).toBe(slug); expect(BRAND_GLYPHS[slug]).toBeTruthy(); });

  it("does not match look-alikes or unknown senders", () => {
    expect(brandSlugForDomain("a@notgithub.com")).toBeUndefined();
    expect(brandSlugForDomain("a@github.com.evil.example")).toBeUndefined();
    expect(brandSlugForDomain("a@acme.example")).toBeUndefined();
    expect(brandSlugForDomain("")).toBeUndefined();
  });
  it("hostOf strips address decoration", () => { expect(hostOf("Bob <b@Mail.Github.com>")).toBe("mail.github.com"); });
});

describe("BrandIcon", () => {
  it("renders the bundled logo for a known brand and initials for an unknown sender", () => {
    const known = render(<BrandIcon domain="a@github.com" name="GitHub" />);
    expect(known.container.querySelector("svg path")?.getAttribute("d")).toBe(BRAND_GLYPHS.github!.path);
    expect(known.getByRole("img", { name: "GitHub" })).toBeTruthy();
    cleanup();
    const unknown = render(<BrandIcon domain="ann@acme.example" name="Ann Lee" />);
    expect(unknown.container.querySelector("svg")).toBeNull();
    expect(unknown.container.textContent).toBe("AL");
  });
});
