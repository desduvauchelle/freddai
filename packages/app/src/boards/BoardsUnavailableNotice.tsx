import { BOARDS_UNAVAILABLE_NOTICE } from "./boards-api";

/** Shown where the global boards strip would be when the host is an older build that does not know Boards. Calm and non-blocking; clears itself once a later poll succeeds. */
export function BoardsUnavailableNotice() {
  return <p className="board-inline-notice board-unavailable-notice" role="status">{BOARDS_UNAVAILABLE_NOTICE}</p>;
}
