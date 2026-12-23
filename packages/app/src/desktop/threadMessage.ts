import { invoke } from "@tauri-apps/api/core";
import type { FetchOriginal, OriginalMessage } from "../conversation/quote";

/** Host lookup of one message's full text for a quote line: `{ found: false }` when the thread exists but the message does not; any other failure rejects. */
export const threadMessageFetcher = (thread: string): FetchOriginal => id => invoke<OriginalMessage>("thread_message", { thread, id });
