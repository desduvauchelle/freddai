import { createRoot } from 'react-dom/client';
import { MobileApp } from '../../src/mobile/MobileApp';
import { createFixtureClient } from '../../src/mobile/fixture-client';
import '@freddai/ui/styles.css';
// Offline companion layout with the stock fixture client; `window.__client` lets a driver flip a thread status (action 'stop' -> done).
const client = createFixtureClient();
Object.assign(window, { __client: client });
createRoot(document.getElementById('root')!).render(<MobileApp client={client} />);
