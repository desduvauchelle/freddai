import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RecordingReview, type ReviewRequest } from "./RecordingReview";

afterEach(cleanup);
it("copies the exact approval batch and excludes unknown and protected recordings", async () => {
  const user = userEvent.setup();
  const due = {path:"/fixture/microphone.wav",kind:"Voice",bytes:123,managed:true,shown:1,due:true};
  const items = [due,{...due,path:"/fixture/voice.wav",kind:"Voice",shown:null,due:false},
    {...due,path:"/fixture/import.m4a",managed:false,shown:null,due:false}];
  const request: ReviewRequest = vi.fn(async ({keep,enabled=true}) => ({enabled, items:items.filter(i=>i.path!==keep)}));
  render(<RecordingReview request={request} />);
  await user.click(await screen.findByText("Copy Trash approval request"));
  const text = await navigator.clipboard.readText();
  expect(text.split("\n").slice(1)).toEqual(["/fixture/microphone.wav · 123 bytes"]);
  await user.click(screen.getByText(/Ready for Trash/));
  await user.click(screen.getByText("/fixture/microphone.wav").parentElement!.querySelector("button")!);
  expect(request).toHaveBeenCalledWith({keep:due.path});
  expect(screen.queryByText("Copy Trash approval request")).toBeNull();
  await user.click(screen.getByRole("switch"));
  expect(request).toHaveBeenCalledWith({enabled:false});
});
