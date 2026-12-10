/** Structured `companion.call.*` console events plus a loud, user-visible "can't start call" signal. */
export const CALL_PROBLEM_EVENT = 'freddai:call-problem';

const safe = (fields: Record<string, unknown>) => {
  try { return JSON.stringify(fields); } catch { return String(fields); }
};

export function logCall(name: string, fields: Record<string, unknown> = {}): void {
  console.info(`companion.call.${name} ${safe(fields)}`);
}

/** Logs the reason and asks MobileApp to show it in its error surface. Never silent. */
export function reportCallProblem(reason: string, fields: Record<string, unknown> = {}): void {
  const message = /^(Can't start call|Could not|Call )/.test(reason) ? reason : `Can't start call: ${reason}`;
  console.error(`companion.call.blocked ${safe({ reason, ...fields })}`);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<string>(CALL_PROBLEM_EVENT, { detail: message }));
}
