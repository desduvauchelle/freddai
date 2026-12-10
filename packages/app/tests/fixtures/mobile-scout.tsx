import { createRoot } from 'react-dom/client';
import { MobileApp } from '../../src/mobile/MobileApp';
import { createFixtureClient } from '../../src/mobile/fixture-client';
import '@freddai/ui/styles.css';
// The offline fixture Mac (no pairing, accounts or provider). ?theme=dark switches to the dark appearance.
const dark = new URLSearchParams(location.search).get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
createRoot(document.getElementById('root')!).render(<MobileApp client={createFixtureClient()} />);
