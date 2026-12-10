import type { OfficeAgent } from "./officeModel";

type RGB = [number, number, number];
type CreatureOptions = { t: number; phase: number; walking?: boolean; face?: number; variant: number; state?: OfficeAgent["state"]; jump?: number; wave?: number; kick?: boolean };

/** Original pocket creatures: flat voxel facets, bare expressive eyes, and botanical/mineral crowns.
 * Coordinates retain Campus's existing foot anchor and height, including reduced-motion inputs. */
export function drawCreature(c: CanvasRenderingContext2D, px: number, py: number, H: number, tint: RGB, o: CreatureOptions) {
  const color = (shade: number) => `rgb(${tint.map(v => Math.round(shade > 1 ? v + (255 - v) * (shade - 1) : v * shade)).join(",")})`;
  const walk = o.walking ? Math.sin(o.t * 10 + o.phase) : 0;
  const bob = Math.abs(walk) * 0.055;
  c.save(); c.translate(px, py); c.scale(H, H);
  c.fillStyle = "rgba(20,36,24,.2)";
  c.beginPath(); c.ellipse(0, 0, .34, .075, 0, 0, Math.PI * 2); c.fill();
  c.translate(walk * .025, -bob - (o.jump ?? 0) / H);
  const polygon = (points: number[][], fill: string) => {
    c.beginPath(); points.forEach(([x, y], i) => i ? c.lineTo(x!, y!) : c.moveTo(x!, y!)); c.closePath(); c.fillStyle = fill; c.fill();
  };
  const kind = ((o.variant % 4) + 4) % 4;
  // Small square toes and paddle arms keep walking, waving and football readable.
  for (const side of [-1, 1]) {
    const lift = o.kick && side > 0 ? Math.abs(Math.sin(o.t * 3.4 + o.phase)) * .2 : Math.max(0, walk * side) * .07;
    c.fillStyle = color(.62); c.fillRect(side * .15 - .075, -.095 - lift, .15, .1);
    c.save(); c.translate(side * .31, -.37);
    c.rotate(side > 0 && o.wave ? -2.5 + Math.sin(o.t * 9 + o.phase) * .35 * o.wave : -side * .25 + walk * side * .2);
    c.fillStyle = color(.8); c.fillRect(-.055, -.045, .11, .23); c.restore();
  }
  // Broad cut-corner body with a light top plane and shaded right side; no costume.
  polygon([[-.3,-.66],[-.22,-.79],[.22,-.79],[.32,-.67],[.32,-.18],[.2,-.08],[-.22,-.08],[-.3,-.18]], color(1));
  polygon([[-.3,-.66],[-.22,-.79],[.22,-.79],[.32,-.67],[.2,-.61],[-.2,-.61]], color(1.38));
  polygon([[.2,-.61],[.32,-.67],[.32,-.18],[.2,-.08]], color(.72));
  // Four related silhouettes: moss crown, twin crystals, side fins, offset pebble shoots.
  if (kind === 0) {
    polygon([[0,-.77],[-.19,-.86],[-.22,-1],[-.05,-.94],[.04,-.8]], color(.68));
    polygon([[0,-.78],[.04,-.95],[.22,-.98],[.17,-.83]], color(1.5));
  } else if (kind === 1) {
    polygon([[-.2,-.77],[-.2,-.94],[-.12,-1.02],[-.04,-.93],[-.04,-.77]], color(1.5));
    polygon([[.06,-.77],[.08,-.9],[.15,-.96],[.22,-.86],[.2,-.77]], color(.8));
  } else if (kind === 2) {
    polygon([[-.29,-.58],[-.45,-.76],[-.45,-.91],[-.24,-.77]], color(1.35));
    polygon([[.28,-.58],[.44,-.76],[.44,-.91],[.22,-.77]], color(.8));
  } else {
    c.fillStyle = color(.7); c.fillRect(-.16,-.94,.1,.18); c.fillRect(.09,-.87,.1,.1);
    c.fillStyle = color(1.45); c.fillRect(-.2,-1,.18,.1); c.fillRect(.06,-.94,.16,.09);
  }
  const face = (o.face ?? 0) * .025;
  const two = kind === 1 || kind === 2;
  for (const ex of two ? [-.12,.10] : [-.015]) {
    const r = two ? .105 : .17;
    const x = ex + face, y = -.48;
    c.fillStyle = "#fffdf4"; c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#253d48"; c.beginPath(); c.arc(x + face, y + .008, r * .53, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#ffffff"; c.beginPath(); c.arc(x + face - r * .16, y - r * .19, r * .18, 0, Math.PI * 2); c.fill();
  }
  c.strokeStyle = "#26353e"; c.lineWidth = .025; c.lineCap = "round";
  c.beginPath(); c.moveTo(-.085 + face, -.245); c.quadraticCurveTo(face, -.17, .085 + face, -.245); c.stroke();
  c.fillStyle = color(1.48); c.fillRect(-.22,-.29,.065,.035); c.fillRect(.135,-.29,.065,.035);
  c.restore();
}
