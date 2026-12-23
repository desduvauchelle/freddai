// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MessageMarkdown } from "./MessageMarkdown";

afterEach(cleanup);

describe("MessageMarkdown code fences", () => {
  it("renders the code plain immediately, then highlights it with the real shiki plugin", async () => {
    const { container } = render(<MessageMarkdown text={"```ts\nconst answer: number = 42;\n```"} />);
    const block = () => container.querySelector("[data-streamdown='code-block-body'], pre");
    expect(block()?.textContent).toContain("const answer");
    const styled = () => Array.from(container.querySelectorAll("span")).some(span => /--shiki|color:/.test(span.getAttribute("style") ?? ""));
    expect(styled()).toBe(false);
    await waitFor(() => expect(styled()).toBe(true), { timeout: 15000 });
    expect(block()?.textContent).toContain("const answer");
  }, 20000);
});
