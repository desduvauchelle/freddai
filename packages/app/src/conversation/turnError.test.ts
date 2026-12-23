import { describe, expect, it } from 'vitest';
import { describeTurnError } from './turnError';

const RAW = 'Service connectors (composio) unavailable: composio: GET /connected_accounts -> HTTP 500: {"error":{"message":"Failed to fetch API key information from DB","code":809,"slug":"APIKey_InternalServerError","status":500,"request_id":"93480f4d-07a6-45f5-ba0d-62be20ae6f5a","suggested_fix":"Please retry the request. If the issue persists, contact support."}}';

describe('describeTurnError', () => {
  it('turns the raw provider 500 of 2026-12-21 into one plain line that keeps the request id', () => {
    const shown = describeTurnError(RAW);
    expect(shown.kind).toBe('services');
    expect(shown.text).toBe('Connected services were unavailable when this turn started (Composio, HTTP 500, request 93480f4d-07a6-45f5-ba0d-62be20ae6f5a). The model was never reached, so nothing was done.');
    expect(shown.text).not.toMatch(/[{}"]|suggested_fix/);
  });
  it('reads the compact host form and transport failures', () => {
    expect(describeTurnError('Service connectors (composio) unavailable: composio: GET /connected_accounts -> HTTP 500: Failed (APIKey_InternalServerError, code 809, request 93480f4d-07a6-45f5-ba0d-62be20ae6f5a)').text).toContain('(Composio, HTTP 500, request 93480f4d-07a6-45f5-ba0d-62be20ae6f5a)');
    expect(describeTurnError('Service connectors (composio) unavailable: composio: GET /connected_accounts: request failed (timeout): error sending request. Could not load connected services. Check connectivity and retry.').text).toContain('(Composio, no answer in time)');
  });
  it('leaves every other error exactly as stored (a genuine model failure)', () => {
    for (const error of ['Agent exited with code 1', 'No available model at this level on this account (it has: gpt-6-luna). Pick another level or connection, or choose Custom.', 'Rate limit {"retry":3}'])
      expect(describeTurnError(error)).toEqual({ kind: 'other', text: error });
  });
});
