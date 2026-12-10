// Offline fixture: the full Scout app on the Inflow page with ~20 emails no bucket owns. ?theme=dark
import { createRoot } from 'react-dom/client';
import { ScoutApp } from '../../src/desktop/scout/ScoutApp';
import { NOW, testState } from '../../src/desktop/scout/inflow/test-state';
import type { Item } from '../../src/desktop/scout/types';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';

const senders: [string, string, string][] = [
  ['Amazon', 'Your order has shipped', 'Your package with the standing desk is on its way and should arrive Thursday.'],
  ['Robinhood', 'Your weekly account summary', 'Here is how your portfolio moved this week, plus two new features to try.'],
  ['Mochi Kitchen', 'Order #4471 is ready for pickup', 'Thanks for ordering. Your food will be held at the counter for 20 minutes.'],
  ['Mochi Kitchen', 'Receipt for order #4471', 'Total $34.20, paid with Visa ending 4242. See you again soon.'],
  ['Ifeoma Okpokor', 'Contact | LiveCase | bug', 'You have been contacted: I selected Team by mistake and want Single Player with AI role plays.'],
  ['Maple Elementary', 'This week at Maple', 'Spirit week starts Monday. Wear your class colour and bring a water bottle.'],
  ['GitHub', '[livecase/app] Run failed: CI', 'The run for main failed in the unit-tests job. View the logs to see what happened.'],
  ['Amazon', 'Delivered: your package', 'Your package was delivered to the front porch at 2:14 PM today.'],
  ['Robinhood', 'A change to your account terms', 'We are updating our customer agreement. No action is needed from you.'],
  ['Maple Elementary', 'Picture day is Friday', 'Order forms are due Wednesday. Late forms can be paid on the day.'],
  ['Substack', 'New from The Pragmatic Engineer', 'This week: how the best teams run incident reviews without blame.'],
  ['Northwind Learning', 'Co-branded case series?', 'We would love to explore a partnership around a co-branded case series.'],
  ['Vercel', 'Deployment failed for freddai-web', 'The deployment to production failed during the build step.'],
  ['Mochi Kitchen', 'We miss you, 15% off inside', 'Come back this weekend and enjoy 15% off your next order.'],
  ['Ifeoma Okpokor', 'Re: Contact | LiveCase | bug', 'Thanks for the quick fix, it works now.'],
  ['Amazon', 'Arriving tomorrow: standing desk', 'Your order is out for delivery tomorrow between 9 AM and 1 PM.'],
  ['Calendly', 'New event: Intro call with Steven', 'Steven Hyde scheduled a 30 minute call for Thursday at 10:30 AM.'],
  ['Robinhood', 'Dividend received', 'You received a $12.40 dividend from your holdings.'],
  ['Maple Elementary', 'Field trip permission slip', 'Please sign and return the permission slip for the science museum trip.'],
  ['Substack', 'Your weekly digest', 'Five posts you might have missed from the writers you follow.'],
];
const mails: Item[] = senders.map(([name, title, preview], i) => ({
  id: `nb${i}`, sourceId: 's-gmail-lc', type: 'email', title, preview, workspaceId: 'w-lc', projectId: 'p-support', status: 'new', lane: 'focus',
  receivedAt: NOW - (i + 1) * 47 * 60000 - (i > 12 ? 86400000 : 0), followThrough: false, pinned: false, from: { name, email: `${name.toLowerCase().replace(/\W/g, '')}@example.com` },
  labels: i % 4 === 3 ? ['INBOX'] : ['INBOX', 'UNREAD'], data: { kind: 'notification', app: 'x' },
}));
const state = { ...testState, items: { ...testState.items, items: [...testState.items.items, ...mails] } };
createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh', background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui, sans-serif' }}>
    <ScoutApp state={state} now={NOW} initialView={{ kind: 'inflow' }} accounts={[{ id: 'a1', name: 'Claude · LC', provider: 'claude' }]} />
  </div>);
