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
    e(1, 12 * MIN, "b-shipping", "Shipping", "UPS", "mcinfo@ups.example", "Your package is out for delivery", "Your order of the standing desk converter ships today and should arrive between 2 and 6 PM. A signature is required.", ["Arrives 2-6 PM today", "Signature required"]),
    e(2, 2 * HOUR, "b-bank", "Bank statements", "Northwind Bank", "statements@northwind-bank.example", "Your November statement is ready", "Your statement closed at $4,218.60. One new recurring charge appeared: $19.99 to CloudNotes.", ["Balance $4,218.60", "New charge: CloudNotes $19.99"]),
    e(3, 3 * HOUR, "b-team", "Team FYI", "Hannah Liu", "hannah.liu@livecase.example", "FYI: Safari freeze fix is shipping Thursday", "Hannah says the Safari 17 freeze is fixed and goes out with Thursday's release. Support can tell affected customers.", ["Ships Thursday", "Tell affected customers"], { itemId: "tc-3", threadId: "thread-3" }),
    e(4, 5 * HOUR, "b-school", "School", "Oakridge Elementary", "office@oakridge.example", "Picture day and early dismissal", "Picture day is Friday. Wednesday is an early dismissal at 12:30 for teacher training. Order forms are due by Tuesday.", ["Early dismissal Wed 12:30", "Order forms due Tue"]),
    e(5, 7 * HOUR, "b-news", "Newsletters", "Stratechery", "email@stratechery.example", "The AI platform shift, again", "Argues that the next platform fight is over who owns the agent layer rather than the model. Mentions three companies to watch.", ["Agent layer vs model"]),
    e(6, 1 * DAY + 2 * HOUR, "b-bank", "Bank statements", "Northwind Bank", "alerts@northwind-bank.example", "Large purchase alert", "A card purchase of $612.00 at Brightline Electronics was approved.", ["$612.00 at Brightline Electronics"], { error: "model timed out after 30s" }),
    e(7, 1 * DAY + 6 * HOUR, "b-news", "Newsletters", "Morning Brew", "crew@morningbrew.example", "Markets rally on rate-cut hopes", "Stocks rose for a third day. Tech led gains, and oil slipped on weaker demand forecasts.", ["S&P +0.8%", "Oil down 1.4%"]),
    e(8, 3 * DAY, "b-shipping", "Shipping", "Amazon", "shipment-tracking@amazon.example", "Delivered: USB-C hub", "Your USB-C hub was delivered to the front door.", ["Delivered to front door"]),
    e(9, 3 * DAY + 4 * HOUR, "b-school", "School", "Ms. Alvarez", "m.alvarez@oakridge.example", "Field trip permission slip", "The class visits the science museum on the 12th. The signed permission slip and $8 are due by Monday.", ["Slip + $8 due Monday", "Trip on the 12th"]),
    e(10, 9 * DAY, "b-news", "Newsletters", "Lenny's Newsletter", "lenny@lennysnewsletter.example", "How the best PMs run weekly reviews", "Lists five habits of strong weekly reviews, centred on written updates and one decision per meeting.", ["Written updates", "One decision per meeting"]),
  ];
}
