import { describe, expect, it } from "vitest";
import { decodeHtmlEntities as d } from "./html-entities";

describe("decodeHtmlEntities", () => {
  it("decodes named entities", () => {
    expect(d("a &amp; b &lt;c&gt; &quot;x&quot; &apos;y&apos;&nbsp;z")).toBe("a & b <c> \"x\" 'y' z");
  });
  it("decodes decimal and hex numeric entities", () => {
    expect(d("world&#39;s money")).toBe("world's money");
    expect(d("it&#x27;s &#X41; &#128512;")).toBe("it's A 😀");
  });
  it("does not double-decode", () => {
    expect(d("&amp;lt;")).toBe("&lt;");
    expect(d("&amp;#39;")).toBe("&#39;");
  });
  it("leaves invalid code points and unknown entities untouched", () => {
    expect(d("&#0; &#1114112; &#xD800; &#xFFFFFFF; &bogus;")).toBe("&#0; &#1114112; &#xD800; &#xFFFFFFF; &bogus;");
  });
  it("leaves plain text alone", () => {
    expect(d("Fish & chips; 5 < 6")).toBe("Fish & chips; 5 < 6");
    expect(d("")).toBe("");
  });
});
