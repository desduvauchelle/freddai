import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LocalModelSettings } from "./LocalModelSettings";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
const input = () => screen.getByLabelText("Local bucket suggestion model") as HTMLInputElement;

it("saves ~800 ms after typing stops, toasts once, and a blur afterwards does not save again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const onModel = vi.fn(async (_m: string): Promise<string | undefined> => undefined);
  const notify = vi.fn();
  render(<LocalModelSettings model="" onModel={onModel} notify={notify} />);
  fireEvent.change(input(), { target: { value: " llama3 " } });
  await vi.advanceTimersByTimeAsync(700);
  expect(onModel).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  await waitFor(() => expect(onModel).toHaveBeenCalledWith("llama3"));
  fireEvent.blur(input());
  await vi.advanceTimersByTimeAsync(50);
  expect(onModel).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Local model saved" }));
});

it("blur flushes immediately; an unchanged value neither saves nor toasts", async () => {
  const onModel = vi.fn(async (_m: string): Promise<string | undefined> => undefined);
  const notify = vi.fn();
  render(<LocalModelSettings model="qwen" onModel={onModel} notify={notify} />);
  fireEvent.blur(input());
  expect(onModel).not.toHaveBeenCalled();
  fireEvent.change(input(), { target: { value: "mistral" } });
  fireEvent.blur(input());
  await waitFor(() => expect(onModel).toHaveBeenCalledWith("mistral"));
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Local model saved" }));
});

it("a failed save is an error toast with the real message and a Not saved alert", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const onModel = vi.fn(async (_m: string): Promise<string | undefined> => "Could not save scout-buckets.json: disk full");
  const notify = vi.fn();
  render(<LocalModelSettings model="" onModel={onModel} notify={notify} />);
  fireEvent.change(input(), { target: { value: "llama3" } });
  fireEvent.blur(input());
  await waitFor(() => expect(notify).toHaveBeenCalledWith({ error: true, title: "Could not save local model", body: "Could not save scout-buckets.json: disk full" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Not saved: Could not save scout-buckets.json: disk full");
  expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Local model saved" }));
});
