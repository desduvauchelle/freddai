/** Shared constants for the Agents & accounts settings page and its Add connection dialog. */
export const accountColors = ["#b59ae9", "#77b9df", "#8ec6a2", "#e7a17d", "#e89cbd", "#d9c079"];
export const providerNames: Record<string, string> = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity CLI", gemini: "Gemini CLI (legacy)", grok: "Grok", ollama: "Ollama", openrouter: "OpenRouter", opencode: "OpenCode", cursor: "Cursor CLI", copilot: "Copilot CLI" };
/** Providers that only ever follow the CLI's own shared sign-in (no separate browser login). */
export const SHARED_CLI_PROVIDERS = ["antigravity", "ollama", "opencode", "cursor", "copilot"];
/** Providers whose browser sign-in finishes on its own and is reported by `login_state`. */
export const BROWSER_LOGIN_PROVIDERS = ["codex", "grok"];
/** The agent types the Add connection dialog offers (gemini only appears while an account for it exists). */
export const addableProviders = (hasGemini: boolean) => ["codex", "claude", "antigravity", "grok", "ollama", "opencode", "cursor", "copilot", ...(hasGemini ? ["gemini"] : [])];
