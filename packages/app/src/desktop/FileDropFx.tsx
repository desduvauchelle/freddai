import { Paperclip } from "lucide-react";

/** The composer's file-drop treatment (marching ants + "Drop to attach" pill) for a card; styled by the shared rules in desktop.css under `[data-file-drop="true"]`. */
export function FileDropFx() {
  return <><svg className="composer-ants" aria-hidden="true"><rect /></svg><div className="composer-drop-hint" aria-hidden="true"><span><Paperclip size={16} />Drop to attach</span></div></>;
}
