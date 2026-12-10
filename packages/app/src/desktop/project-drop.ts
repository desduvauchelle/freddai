// DOM bounds use CSS pixels. wry reports drop positions in logical points on macOS
// (already CSS pixels) but physical pixels on Windows/Linux.
export function dropPositionScale(platform: string, devicePixelRatio: number) {
  return /Mac/.test(platform) ? 1 : devicePixelRatio;
}

export function projectDropTarget(
  position: { x: number; y: number },
  bounds: { left: number; right: number; top: number; bottom: number } | undefined,
  scale: number,
  blocked: boolean,
) {
  if (blocked || !bounds || scale <= 0) return false;
  const x = position.x / scale, y = position.y / scale;
  return x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
}
