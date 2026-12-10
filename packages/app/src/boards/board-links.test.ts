import { describe, expect, it } from "vitest";
import { boardLinkId, isLocalBoardHost, routeBoardLink } from "./board-links";

describe("routeBoardLink", () => {
  it("routes thread and board links", () => {
    expect(routeBoardLink("freddai://thread/abc-123")).toEqual({ kind: "thread", id: "abc-123" });
    expect(routeBoardLink("freddai://board/p_9")).toEqual({ kind: "board", id: "p_9" });
  });
  it("resolves freddai://board/<id> and the legacy freddai://page/<id> to the same board id, for old and new id prefixes", () => {
    for (const id of ["board_0123456789ab", "page_0123456789ab", "p_9", "plain-id"]) {
      expect(boardLinkId(`freddai://board/${id}`)).toBe(id);
      expect(boardLinkId(`freddai://page/${id}`)).toBe(id);
      expect(routeBoardLink(`freddai://page/${id}`)).toEqual(routeBoardLink(`freddai://board/${id}`));
      expect(routeBoardLink(`freddai://page/${id}/`)).toEqual({ kind: "board", id });
    }
    expect(boardLinkId("freddai://boards/x")).toBeUndefined();
    expect(boardLinkId("freddai://page/")).toBeUndefined();
  });
  it("opens http, https and mailto outside the app", () => {
    expect(routeBoardLink("https://example.com/a?b=1")).toEqual({ kind: "external", url: "https://example.com/a?b=1" });
    expect(routeBoardLink("http://example.com")).toEqual({ kind: "external", url: "http://example.com/" });
    expect(routeBoardLink("mailto:a@b.co")).toEqual({ kind: "external", url: "mailto:a@b.co" });
  });
  it("blocks every other scheme with the scheme as the reason", () => {
    expect(routeBoardLink("javascript:alert(1)")).toEqual({ kind: "blocked", reason: "javascript" });
    expect(routeBoardLink("data:text/html,<b>x</b>")).toEqual({ kind: "blocked", reason: "data" });
    expect(routeBoardLink("file:///etc/passwd")).toEqual({ kind: "blocked", reason: "file" });
    expect(routeBoardLink("freddai://settings")).toEqual({ kind: "blocked", reason: "freddai" });
    expect(routeBoardLink("  JAVASCRIPT:alert(1)")).toEqual({ kind: "blocked", reason: "javascript" });
  });
  it("blocks empty and malformed links", () => {
    expect(routeBoardLink("").kind).toBe("blocked");
    expect(routeBoardLink("   ").kind).toBe("blocked");
    expect(routeBoardLink("not a link").kind).toBe("blocked");
    expect(routeBoardLink("https://").kind).toBe("blocked");
    expect(routeBoardLink("mailto:").kind).toBe("blocked");
    expect(routeBoardLink("freddai://thread/").kind).toBe("blocked");
    expect(routeBoardLink("freddai://thread/../x").kind).toBe("blocked");
  });
  it("never opens relative, fragment-less local, localhost or own-origin links externally", () => {
    const origin = "http://app.example:8080";
    expect(routeBoardLink("freddai-board://localhost/tok/page2.html", { raw: "./page2.html" }).kind).toBe("blocked");
    expect(routeBoardLink(`${origin}/page2.html`, { raw: "page2.html", origin }).kind).toBe("blocked");
    expect(routeBoardLink("http://localhost:5173/x").kind).toBe("blocked");
    expect(routeBoardLink("http://localhost:5173/x", { raw: "http://localhost:5173/x" }).kind).toBe("blocked");
    expect(routeBoardLink("http://127.0.0.1:8080").kind).toBe("blocked");
    expect(routeBoardLink("http://[::1]:8080/").kind).toBe("blocked");
    expect(routeBoardLink("http://0.0.0.0/").kind).toBe("blocked");
    expect(routeBoardLink("http://freddai-board.localhost/tok").kind).toBe("blocked");
    expect(routeBoardLink(`${origin}/x`, { origin }).kind).toBe("blocked");
    expect(routeBoardLink("file:///a/b.html").kind).toBe("blocked");
    expect(routeBoardLink("about:blank").kind).toBe("blocked");
    expect(routeBoardLink("freddai://thread/abc", { raw: "freddai://thread/abc" })).toEqual({ kind: "thread", id: "abc" });
    expect(routeBoardLink("https://example.com", { raw: "https://example.com", origin })).toEqual({ kind: "external", url: "https://example.com/" });
    expect(routeBoardLink("mailto:a@b.c", { raw: "mailto:a@b.c" })).toEqual({ kind: "external", url: "mailto:a@b.c" });
  });
  it("classifies local hosts", () => {
    for (const h of ["localhost", "LOCALHOST", "a.localhost", "127.0.0.1", "127.3.4.5", "::1", "[::1]", "0.0.0.0"]) expect(isLocalBoardHost(h), h).toBe(true);
    for (const h of ["example.com", "localhost.example.com", "128.0.0.1"]) expect(isLocalBoardHost(h), h).toBe(false);
  });
});
