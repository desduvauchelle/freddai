// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { isTauri } from "@tauri-apps/api/core";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { MessageMarkdown } from "./MessageMarkdown";
import { LocalPageContext } from "./GeneratedFile";
import { BrowserContext } from "./browser-context";
import { MarkdownPanelContext } from "./markdown-panel-context";
import { PreviewContext, PreviewExternalContext } from "./localhostPreview";
import { ThreadLinksContext } from "./ThreadLinksContext";
import { MessageAttachmentsProvider } from "./messageAttachments";
vi.mock("@tauri-apps/api/core", () => ({ isTauri: vi.fn(() => true) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined), openPath: vi.fn(), revealItemInDir: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.mocked(isTauri).mockReset().mockReturnValue(true); });

describe("message links", () => {
  it("routes the external button of a localhost link through PreviewExternalContext with the exact href", async () => {
    const ext = vi.fn().mockResolvedValue({ where: "mac" });
    render(<PreviewExternalContext.Provider value={ext}><MessageMarkdown text={"[App](http://localhost:3000/a?x=1&y=2#h)"} /></PreviewExternalContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: /Open in default browser/ }));
    expect(ext).toHaveBeenCalledWith("http://localhost:3000/a?x=1&y=2#h");
    expect(openUrl).not.toHaveBeenCalled();
    expect((await screen.findByRole("status")).textContent).toContain("Opened on your Mac's default browser");
  });
  it("shows the code when the host rejects the external open", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const ext = vi.fn().mockRejectedValue("external_open_failed");
    render(<PreviewExternalContext.Provider value={ext}><MessageMarkdown text={"[App](http://localhost:3000/a)"} /></PreviewExternalContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: /Open in default browser/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("external_open_failed");
    expect(err).toHaveBeenCalledWith("preview_external_open_failed", expect.anything());
    err.mockRestore();
  });
  it("does not route non-localhost links through PreviewExternalContext", () => {
    const ext = vi.fn().mockResolvedValue({ where: "device" });
    render(<PreviewExternalContext.Provider value={ext}><MessageMarkdown text={"[Docs](https://example.com/docs?q=1)"} /></PreviewExternalContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: /Open in default browser/ }));
    expect(ext).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledWith("https://example.com/docs?q=1");
  });
  it("opens Markdown and bare localhost URLs in the default native browser without duplicating labels", () => {
    render(<MessageMarkdown text={'[Preview](http://localhost:3000/home) and https://example.com/docs?q=one#two'} />);
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(links[0].textContent).toBe("Preview");
    for (const link of links) fireEvent.click(link);
    expect(openUrl).toHaveBeenNthCalledWith(1, "http://localhost:3000/home");
    expect(openUrl).toHaveBeenNthCalledWith(2, "https://example.com/docs?q=one#two");
  });
  it("keeps code and non-web destinations from launching applications", () => {
    render(<MessageMarkdown text={'[file](file:///tmp/a) [relative](/home) [unsafe](javascript:alert) `http://localhost:3000`\n\n```\nhttps://example.com\n```'} />);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(openUrl).not.toHaveBeenCalled();
  });
  it("renders local file links as buttons, never dead text", () => {
    const { container } = render(<MessageMarkdown text={'[demo](output/email-demo.html) [zip](dist/a.zip) [abs](/tmp/x.txt) [mail](mailto:a@b.c) [top](#intro)'} />);
    expect(screen.getByRole("button", { name: "demo" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "zip" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "abs" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "mail" })).toBeNull();
    expect(container.querySelectorAll("span").length).toBeGreaterThanOrEqual(2);
  });
  it("opens local HTML in the browser panel via the resolved local-page URL", async () => {
    const resolve = vi.fn().mockResolvedValue({ url: "freddai-preview://localhost/tok/customer-email.html", path: "/Users/me/p/customer-email.html" });
    const openBrowser = vi.fn();
    render(<BrowserContext.Provider value={openBrowser}><LocalPageContext.Provider value={resolve}><MessageMarkdown text="[Email](output/customer-email.html)" /></LocalPageContext.Provider></BrowserContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "Email" }));
    await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledWith("freddai-preview://localhost/tok/customer-email.html"));
    expect(resolve).toHaveBeenCalledWith("output/customer-email.html");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open in default app: output/customer-email.html" }));
    await vi.waitFor(() => expect(openPath).toHaveBeenCalledWith("/Users/me/p/customer-email.html"));
    fireEvent.click(screen.getByRole("button", { name: "Reveal in Finder: output/customer-email.html" }));
    await vi.waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith("/Users/me/p/customer-email.html"));
  });
  it("uses a separate browser tab in a web preview", () => {
    vi.mocked(isTauri).mockReturnValueOnce(false);
    render(<MessageMarkdown text="https://example.com" />);
    const link = screen.getByRole("link");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });
  it("reports launch failure without navigating the app", async () => {
    vi.mocked(openUrl).mockRejectedValueOnce(new Error("denied"));
    render(<MessageMarkdown text="http://localhost:3000" />);
    expect(fireEvent.click(screen.getByRole("link"))).toBe(false);
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn’t open the browser");
  });
});

it("offers generated images and PDFs as previews instead of losing local links", async () => {
  render(<MessageMarkdown text={'[Preview design](/tmp/design.png) [A4 PDF](file:///tmp/design.pdf) ![Design](sandbox:/mnt/data/design.png)'} />);
  expect(screen.getByRole("button", { name: "A4 PDF" })).toBeTruthy();
  // Images render inline; without a connected reader each reports why it cannot load.
  expect((await screen.findAllByRole("alert")).map(a => a.textContent)).toEqual([expect.stringContaining("Preview design"), expect.stringContaining("Design")]);
});

it('opens the side panel from the link itself and offers only a default-browser button', async () => {
  const { BrowserContext } = await import('./browser-context');
  const side = vi.fn();
  render(<BrowserContext.Provider value={side}><MessageMarkdown text="[Preview](http://localhost:3000/home)" /></BrowserContext.Provider>);
  expect(screen.queryByRole('button', { name: /Open in side panel/ })).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: 'Preview' }));
  expect(side).toHaveBeenCalledWith('http://localhost:3000/home');
  expect(openUrl).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Open in default browser: http://localhost:3000/home' }));
  expect(openUrl).toHaveBeenCalledWith('http://localhost:3000/home');
  expect(side).toHaveBeenCalledTimes(1);
});
it('reports failure from the explicit default-browser button', async () => {
  vi.mocked(openUrl).mockRejectedValueOnce(new Error('denied'));
  render(<MessageMarkdown text="https://example.com" />);
  fireEvent.click(screen.getByRole('button', { name: 'Open in default browser: https://example.com' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Couldn’t open the browser');
});

describe("thread links", () => {
  it("renders freddai://thread links as live chips that open the thread", () => {
    const openThread = vi.fn();
    render(<ThreadLinksContext.Provider value={{ openThread, threadInfo: id => ({ title: `Title ${id}`, status: "running" }) }}><MessageMarkdown text={"See [Fix login](freddai://thread/abc123) and <freddai://thread/zzz9> now."} /></ThreadLinksContext.Provider>);
    const chips = screen.getAllByRole("button");
    expect(chips.map(c => c.textContent)).toEqual(["Fix login", "Title zzz9"]);
    expect(chips[0].getAttribute("data-status")).toBe("running");
    fireEvent.click(chips[0]);
    expect(openThread).toHaveBeenCalledWith("abc123");
  });
  it("falls back to plain text without a host", () => {
    render(<MessageMarkdown text={"See [Fix login](freddai://thread/abc123)."} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Fix login")).toBeTruthy();
  });
});

describe("localhost links with a preview host", () => {
  it("routes a plain click through the preview opener, not the browser opener", () => {
    const preview = vi.fn().mockResolvedValue(undefined);
    const openBrowser = vi.fn();
    render(<BrowserContext.Provider value={openBrowser}><PreviewContext.Provider value={preview}><MessageMarkdown text="[app](http://127.0.0.1:3000/home)" /></PreviewContext.Provider></BrowserContext.Provider>);
    fireEvent.click(screen.getByRole("link", { name: "app" }));
    expect(preview).toHaveBeenCalledWith("http://localhost:3000/home");
    expect(openBrowser).not.toHaveBeenCalled();
  });
  it("shows the failure with its raw code", async () => {
    const preview = vi.fn().mockRejectedValue("preview_port_unreachable");
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<PreviewContext.Provider value={preview}><MessageMarkdown text="[app](http://localhost:3000/)" /></PreviewContext.Provider>);
    fireEvent.click(screen.getByRole("link", { name: "app" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Nothing is listening on localhost:3000/");
    expect(alert.textContent).toContain("preview_port_unreachable");
  });
  it("offers a Start server button when the link needs confirmation", async () => {
    const preview = vi.fn().mockRejectedValueOnce("preview_server_confirm: npm run dev @ /Users/x/app").mockResolvedValue(undefined);
    render(<PreviewContext.Provider value={preview}><MessageMarkdown text="[app](http://localhost:3000/)" /></PreviewContext.Provider>);
    fireEvent.click(screen.getByRole("link", { name: "app" }));
    const start = await screen.findByRole("button", { name: "Start server for localhost:3000/" });
    expect(screen.getByRole("alert").textContent).toContain("in ~/app");
    fireEvent.click(start);
    await vi.waitFor(() => expect(preview).toHaveBeenLastCalledWith("http://localhost:3000/", { start: true }));
  });
  it("sends a privileged-port localhost link to the browser opener", () => {
    const preview = vi.fn().mockResolvedValue(undefined);
    const openBrowser = vi.fn();
    render(<BrowserContext.Provider value={openBrowser}><PreviewContext.Provider value={preview}><MessageMarkdown text="[web](http://localhost:80/)" /></PreviewContext.Provider></BrowserContext.Provider>);
    fireEvent.click(screen.getByRole("link", { name: "web" }));
    expect(openBrowser).toHaveBeenCalledWith("http://localhost:80/");
    expect(preview).not.toHaveBeenCalled();
  });
  it("keeps non-localhost links on the browser opener", () => {
    const preview = vi.fn().mockResolvedValue(undefined);
    const openBrowser = vi.fn();
    render(<BrowserContext.Provider value={openBrowser}><PreviewContext.Provider value={preview}><MessageMarkdown text="[docs](https://example.com/docs)" /></PreviewContext.Provider></BrowserContext.Provider>);
    fireEvent.click(screen.getByRole("link", { name: "docs" }));
    expect(openBrowser).toHaveBeenCalledWith("https://example.com/docs");
    expect(preview).not.toHaveBeenCalled();
  });
});

describe("streamdown rendering", () => {
  it("repairs an unterminated **bold while streaming", () => {
    const { container } = render(<MessageMarkdown text="Working on **bold text" streaming />);
    expect(container.querySelector("strong")?.textContent).toBe("bold text");
  });
  it("highlights fenced code with Shiki tokens and offers a copy button", async () => {
    const { container } = render(<MessageMarkdown text={"```ts\nconst answer: number = 42;\n```"} />);
    await vi.waitFor(() => expect(container.querySelector("[data-streamdown='code-block-body'] span[style*='--sdm-c']")).not.toBeNull());
    expect(container.querySelector("[data-streamdown='code-block']")?.getAttribute("data-language")).toBe("ts");
    expect(container.querySelector("[data-streamdown='code-block-copy-button']")).not.toBeNull();
  });
  it("keeps literal angle-bracket tags as text instead of sanitizing them away", () => {
    render(<MessageMarkdown text="Use <thread_id> here" />);
    expect(screen.getByText(/Use <thread_id> here/)).toBeTruthy();
  });
});

describe("attachment references", () => {
  const shot = { id: "att-1", name: "01.png", bytes: 10, mime: "image/png", sha256: "h" };
  const render1 = (file: { id: string }, alt: string) => <img data-attachment-id={file.id} alt={alt} src="x" />;
  it("resolves attachment:<name> against the message's own attachments", () => {
    render(<MessageAttachmentsProvider messageId="m1" attachments={[{ ...shot, id: "other", name: "02.png" }, shot]} render={render1}><MessageMarkdown text="See ![item 4](attachment:01.png) here" /></MessageAttachmentsProvider>);
    const img = screen.getByAltText("item 4");
    expect(img.getAttribute("data-attachment-id")).toBe("att-1");
    expect(document.body.textContent).not.toContain("attachment:");
  });
  it("shows a visible warning and logs when the attachment is missing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<MessageAttachmentsProvider messageId="m9" attachments={[shot]} render={render1}><MessageMarkdown text="![x](attachment:09.png)" /></MessageAttachmentsProvider>);
    expect(screen.getByRole("alert").textContent).toBe("Missing attachment: 09.png");
    expect(warn).toHaveBeenCalledWith("[attachment-ref] missing attachment", { messageId: "m9", name: "09.png", available: ["01.png"] });
    warn.mockRestore();
  });
  it("opens local markdown in the side panel when the context exists, else the dialog", () => {
    const open = vi.fn();
    const { unmount } = render(<MarkdownPanelContext.Provider value={{ open }}><MessageMarkdown text="[Notes](docs/Notes.MD#top)" /></MarkdownPanelContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(open).toHaveBeenCalledWith("docs/Notes.MD#top");
    expect(screen.queryByRole("dialog")).toBeNull();
    unmount();
    render(<MessageMarkdown text="[Notes](docs/notes.md)" />);
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
  it("leaves html and web links alone when the markdown context exists", () => {
    const open = vi.fn();
    render(<MarkdownPanelContext.Provider value={{ open }}><MessageMarkdown text="[Page](out/a.html) [Web](https://example.com/a.md)" /></MarkdownPanelContext.Provider>);
    expect(screen.getByRole("link", { name: "Web" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Page" }));
    expect(open).not.toHaveBeenCalled();
  });
});
