export type CallDelivery = "steer" | "queue" | "launch";

export async function deliverCallText({ busy, steer, send }: { busy: boolean; steer: () => Promise<unknown>; send: () => Promise<CallDelivery> }): Promise<CallDelivery> {
  if (!busy) return send();
  await steer();
  return "steer";
}

/** Appended to a call turn that carries dropped files: lists them so Master Chief can pass the ids on to a project agent. */
export function callAttachmentNote(files: { id: string; name: string }[]): string {
  return `\n\n[Call attachments: ${files.map(f => `${f.name} (id: ${f.id})`).join(", ")} — to give these to a project agent, pass their ids in the "attachments" argument of freddai_start_task or freddai_send_message.]`;
}

/** The banner for a call error. `startBlocked` is true only for the launcher refusing to start (not visible, unavailable, another call active); a running call's own error (e.g. "Could not send speech: …") already says what failed and is shown as is. */
export function callErrorBanner(message: string, startBlocked: boolean): string {
  return startBlocked ? `Couldn’t start the call: ${message}` : message;
}
