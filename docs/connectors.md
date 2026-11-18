# Service connectors

Connect external services (Gmail, Calendar, Slack, Drive, Meet, Notion, Linear, GitHub) through a
pluggable backend. Connected services reach agent threads as one MCP server named `services`
(tools appear as `mcp__services__*`). Code: `crates/core/src/connectors/`.

## The trait (`ServiceConnector`, `connectors/types.rs`)
`id`, `configured`, `set_credential(Option)`, `verify`, `toolkits`, `list`, `connect(toolkit)`,
`disconnect(id)`, `mcp_server(ToolAccess) -> Option<McpServerSpec>`, `is_write_tool`, plus
`enforces_read_only()` (default false) and `secrets()` (values to redact). Errors are strings that
name the provider, HTTP status and a body excerpt. Nothing falls back silently.

## Files under the Freddai root
- `connectors.json`: `{"provider":"composio"}` (default) or `"none"`. Invalid content is an error.
- `connectors/user_id`: stable uuid (0600), the user identity sent to the provider.

## Host commands (host socket and Tauri, same names)
`connectors_status`, `connectors_refresh`, `connectors_set_credential {value|null}`,
`connectors_connect {toolkit}` (returns `{url, connectionId}`), `connectors_disconnect {id}`,
`connectors_provider`, `connectors_set_provider {provider}`. Status-like calls return
`ConnectorsStatus` (camelCase); a failing verify/list sets `error` instead of failing the command.

## Launch behaviour (`agent_mcp.rs`)
If the active connector is configured, `mcp_server(access)` is appended to every thread's MCP list
(Claude `--mcp-config` http entry, Codex `mcp_servers.services.url/http_headers`, ACP http entry).
If it errors, the thread launch fails with that text and logs `connectors.mcp_unavailable`.
Restricted (Scout) runs ask for `ReadOnly`; a provider whose `enforces_read_only()` is false is
refused for those runs rather than trusted by tool name.

## Adding a provider
1. Add `connectors/<name>.rs` implementing `ServiceConnector` (credential in the Keychain via
   `KeychainSecretStore::with_service("com.freddai.connectors")`).
2. Register it in `build()` and `PROVIDERS` in `connectors/mod.rs`.
3. Return `secrets()` so the key is redacted from transcripts (wired through `vault::known_secrets`).

## Composio specifics
- API key lives in the Keychain (service `com.freddai.connectors`, key `composio.api_key`); a file
  store under `connectors/` is used off macOS. Free-tier limits are Composio's (not verified here).
- REST v3.1 at `backend.composio.dev`, `x-api-key` header. Connect uses a hosted Connect Link
  (tool-router session, then `/link`); no callback URL, so the UI should poll `connectors_refresh`.
- Managed OAuth: Google apps may show an unverified-app consent screen and Composio holds the tokens.
- ReadOnly sessions disable `createHint`/`updateHint`/`destructiveHint` tools, the workbench and
  connection management server-side. The MCP headers contain the API key, so it appears in the
  agent process arguments.
- The thread MCP session enables only the toolkits with an active connected account (from
  `list()`); with none, no `services` server is attached. A `list()` failure fails the launch.

## UI
- The "Connected services" panel lives in `packages/app/src/desktop/ConnectedServices.tsx`, mounted in the Connected accounts dialog (`ConnectedAccountsSettings.tsx`), plus Scout's Sources tab. Both share the client and connect-polling helpers in `packages/app/src/connectors-client.ts`.
