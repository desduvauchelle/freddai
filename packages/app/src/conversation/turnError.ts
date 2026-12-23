/** What a failed turn's stored error means to the person reading it. */
export type TurnError = {
  /** `services`: the connected-services provider failed while the turn was being launched; the model was never reached. */
  kind: 'services' | 'other';
  /** One plain line. Never the provider's raw JSON. */
  text: string;
};

const SERVICES = /^Service connectors \(([^)]+)\) unavailable: ([\s\S]*)$/;
const PROVIDER: Record<string, string> = { composio: 'Composio', imap: 'IMAP mail', google: 'Google', apple_mail: 'Apple Mail' };

/**
 * Hosts before 2026-12-22 failed the whole turn when the services provider was down and stored the provider's raw response as the error.
 * Newer hosts keep the turn running and write a notice instead; this keeps an old host's (or an old thread's) failure readable.
 */
export function describeTurnError(error: string): TurnError {
  const match = SERVICES.exec(error.trim());
  if (!match) return { kind: 'other', text: error };
  const [, provider, detail] = match;
  const status = /HTTP (\d{3})/.exec(detail)?.[1];
  const request = /"request_id":\s*"([0-9a-f-]{8,})"/i.exec(detail)?.[1] ?? /\brequest ([0-9a-f-]{8,})/i.exec(detail)?.[1];
  const why = status ? `HTTP ${status}` : /\(timeout\)/.test(detail) ? 'no answer in time' : /\(connection failed\)/.test(detail) ? 'could not be reached' : /read-only/.test(detail) ? 'not available to restricted runs' : '';
  const facts = [PROVIDER[provider] ?? provider, why, request && `request ${request}`].filter(Boolean).join(', ');
  return { kind: 'services', text: `Connected services were unavailable when this turn started (${facts}). The model was never reached, so nothing was done.` };
}
