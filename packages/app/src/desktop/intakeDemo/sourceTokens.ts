const sources = [
  { color: "#ffcb59", path: "M-18 -16H18Q23 -16 23 -11V11Q23 16 18 16H-18Q-23 16 -23 11V-11Q-23 -16 -18 -16Z M-20 -11L-3 1Q0 3 3 1L20 -11" },
  { color: "#7be2ce", path: "M-10 -19H10Q23 -19 23 -6V3Q23 15 10 15H2L-9 22L-8 15H-10Q-23 15 -23 3V-6Q-23 -19 -10 -19Z" },
  { color: "#ff9aaf", path: "M-18 -13L-5 -1L-18 11 M3 11H21" },
  { color: "#b8a2ff", path: "M-20 -13Q-21 -17 -16 -20L-10 -21Q-7 -21 -6 -18L-2 -9Q-1 -7 -4 -4L-7 -1Q-3 5 3 8L7 4Q9 2 12 4L20 8Q22 9 21 13L19 18Q17 22 12 21C-4 19 -18 4 -20 -13Z" },
];

export function makeSourceTokens() {
  const burst = new Path2D();
  for (let n = 0; n < 24; n++) {
    const angle = n * Math.PI / 12;
    const radius = n % 2 ? 39 : 47;
    burst.lineTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
  }
  burst.closePath();

  return sources.map(({color, path}, kind) => {
    const tile = document.createElement("canvas");
    tile.width = tile.height = 200;
    const g = tile.getContext("2d")!;
    g.scale(2, 2);
    g.translate(50, 50);
    g.lineJoin = g.lineCap = "round";
    g.lineWidth = 4;
    g.fillStyle = color;
    g.fill(burst);
    g.strokeStyle = "#1d2330";
    g.stroke(burst);
    g.save();
    g.clip(burst);
    g.fillStyle = "#19213766";
    for (let y = 10; y < 45; y += 5) {
      for (let x = -45; x < 46; x += 5) {
        if (x*x + y*y <= 850) continue;
        g.beginPath();
        g.arc(x, y, 1.2, 0, Math.PI * 2);
        g.fill();
      }
    }
    g.restore();
    const glyph = new Path2D(path);
    for (const offset of [2, 0]) {
      g.save();
      g.translate(offset, offset);
      g.strokeStyle = g.fillStyle = offset ? "#fffdf8" : "#1d2330";
      g.lineWidth = (offset ? 7 : 5.5) + (kind === 2 ? 1 : 0);
      g.stroke(glyph);
      if (kind === 1) {
        for (const x of [-10, 0, 10]) {
          g.beginPath();
          g.arc(x, -2, 2.7, 0, Math.PI * 2);
          g.fill();
        }
      }
      g.restore();
    }
    return tile;
  });
}

export function makeNotificationBadges() {
  return ["1", "3", "4", "9"].map(digit => {
    const tile = document.createElement("canvas");
    tile.width = tile.height = 128;
    const g = tile.getContext("2d")!;
    g.fillStyle = "#ec2538";
    g.beginPath();
    g.arc(64, 64, 60, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = "#121212";
    g.lineWidth = 5;
    g.stroke();
    g.fillStyle = "white";
    g.font = "bold 69px system-ui";
    const metrics = g.measureText(digit);
    const x = 64 + (metrics.actualBoundingBoxLeft - metrics.actualBoundingBoxRight) / 2;
    const y = 64 + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2;
    g.fillText(digit, x, y);
    return tile;
  });
}
