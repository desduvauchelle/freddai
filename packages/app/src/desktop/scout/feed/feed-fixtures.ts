import type { FeedEntry } from "./feed-model";

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const ACCOUNT = "denis@livecase.example";

/** Synthetic Feed for sample data / browser preview, relative to `now`. `tc-3` is also a sample inbox item, so one post opens the item panel and the rest open the raw thread. */
export function sampleFeed(now: number): FeedEntry[] {
  const e = (n: number, ago: number, bucketId: string, bucketName: string, fromName: string, fromEmail: string, subject: string, summary: string, highlights: string[], extra: Partial<FeedEntry> = {}): FeedEntry => ({
    id: `feed-${n}`, itemId: `feed-item-${n}`, account: ACCOUNT, threadId: `thread-${n}`, messageId: `msg-${n}`, bucketId, bucketName, fromName, fromEmail, subject, summary, highlights,
    receivedAt: new Date(now - ago).toISOString(), createdAt: new Date(now - ago + MIN).toISOString(), ...extra,
  });
  return [
    e(1, 12 * MIN, "b-build", "Build & job failures", "Vercel", "notifications@vercel.com", "Failed production deployment on main", "The build for recursive-solutions-ai/freddai failed during `next build`.", ["Type error in app/page.tsx"], { headline: "Production build failed on main", link: { label: "View run", url: "https://vercel.com/example/deployments/1" }, read: false }),
    e(2, 40 * MIN, "b-build", "Build & job failures", "GitHub", "notifications@github.com", "[freddai] Run failed: CI - main (a1b2c3d)", "The CI workflow failed on the lint job after 3m 12s.", ["lint job failed", "3m 12s"], { headline: "CI failed on main: lint job", link: { label: "View run", url: "https://github.com/example/actions/runs/1" } }),
    e(3, 2 * HOUR, "b-team", "Team FYI", "Hannah Liu", "hannah.liu@livecase.example", "FYI: Safari freeze fix is shipping Thursday", "Hannah says the Safari 17 freeze is fixed and goes out with Thursday's release. Support can tell affected customers.", ["Ships Thursday"], { itemId: "tc-3", threadId: "thread-3", read: true }),
    e(4, 3 * HOUR, "b-shipping", "Amazon deliveries", "Amazon", "order-update@amazon.com", "Delivered 1 item: Camera Accessories", "Left near the front door.", [], { headline: "Delivered: Anker USB-C hub", read: true, order: { status: "delivered", items: [{ name: "Anker 7-in-1 USB-C hub", qty: 1, price: 29.99 }, { name: "Camera lens cleaning kit", qty: 2, price: 8.5 }], total: 46.99, currency: "USD", orderNumber: "113-5230750-7628269", arrival: dayAhead(now, 0) } }),
    e(5, 5 * HOUR, "b-shipping", "Amazon deliveries", "Amazon", "auto-confirm@amazon.com", "Ordered 1 item: Personal Care", "Order placed.", [], { headline: "Ordered: 1 item, Personal Care", order: { status: "ordered", items: [], orderNumber: "111-3822910-5030622", arrival: dayAhead(now, 3) } }),
    e(6, 7 * HOUR, "b-invest", "Robinhood", "Robinhood", "noreply@robinhood.com", "Your weekly dividend summary", "You received 3 dividend payments this week.", ["$12.40 dividends"], { headline: "$12.40 in dividends this week" }),
    e(7, 1 * DAY + 2 * HOUR, "b-shipping", "Amazon deliveries", "Amazon", "shipment-tracking@amazon.com", "Shipped 1 item: Personal Care", "Your package is on its way.", [], { headline: "Shipped: 1 item, Personal Care", link: { label: "Track package", url: "https://www.amazon.com/progress-tracker/package" }, order: { status: "shipped", items: [], orderNumber: "111-3822910-5030622", arrival: dayAhead(now, 2) } }),
    e(8, 1 * DAY + 6 * HOUR, "b-bank", "Bank statements", "Bank of America", "statements@bankofamerica.com", "Your November statement is ready", "Your statement closed at $4,218.60. One new recurring charge appeared: $19.99 to CloudNotes.", ["Balance $4,218.60", "New: CloudNotes $19.99"], { headline: "November statement ready: $4,218.60", read: true }),
    e(9, 3 * DAY, "b-bank", "Bank statements", "Northwind Bank", "alerts@northwind-bank.example", "Large purchase alert", "A card purchase of $612.00 at Brightline Electronics was approved.", ["$612.00"], { error: "model timed out after 30s" }),
    e(10, 4 * DAY, "b-school", "School", "Oakridge Elementary", "office@oakridge.example", "Picture day and early dismissal", "Picture day is Friday. Wednesday is an early dismissal at 12:30. Order forms are due by Tuesday.", ["Forms due Tue", "Early dismissal Wed"], { read: true }),
  ];
}

/** `YYYY-MM-DD` n days after `now` (local). */
function dayAhead(now: number, n: number): string {
  const d = new Date(now + n * DAY);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
