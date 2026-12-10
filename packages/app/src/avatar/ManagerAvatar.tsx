import type { ManagerAvatarChoice } from "@freddai/shared/agent/types";
import { defaultFurFor, isFur, type Fur } from "./fur";
import { defaultSoftColorFor, isSoftColor, isSoftShape } from "./soft";
import { PixelTamias, type PixelState } from "./PixelTamias";
import { SoftTamias } from "./SoftTamias";

/** One manager's avatar: the project-letter circle (default), the pixel mascot, or the soft vector mascot. Unknown or missing styles fall back to the letter. */
export function ManagerAvatar({ avatar, name, color, size = 40, state = "idle", frozen = false }: {
  avatar?: ManagerAvatarChoice | null; name: string; color?: string | null; size?: number; state?: PixelState; frozen?: boolean;
}) {
  const label = `${name} avatar`;
  if (avatar?.style === "pixel") {
    const fur: Fur = isFur(avatar.fur) ? avatar.fur : defaultFurFor(color);
    return <span className="manager-avatar" data-style="pixel" style={{ width: size, height: size }}><PixelTamias fur={fur} state={state} size={size} frozen={frozen} label={label} /></span>;
  }
  if (avatar?.style === "soft") {
    return <span className="manager-avatar" data-style="soft" style={{ width: size, height: size }}>
      <SoftTamias shape={isSoftShape(avatar.shape) ? avatar.shape : "pip"} color={isSoftColor(avatar.color) ? avatar.color : defaultSoftColorFor(color)} state={state} size={size} frozen={frozen} label={label} />
    </span>;
  }
  return <span className="chief-avatar" data-style="letter" role="img" aria-label={label} style={{ background: color ?? "var(--muted-foreground)", width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.38)) }}>
    {(name.trim()[0] ?? "?").toUpperCase()}
  </span>;
}
