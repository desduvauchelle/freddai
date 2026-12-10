// Offline fixture for the companion Show and tell screen (phone). Needs the Vite dev server.
import { createRoot } from 'react-dom/client';
import { ShowAndTellScreen } from '../../src/mobile/ShowAndTellScreen';
import '@freddai/ui/styles.css';
import '../../src/mobile/mobile.css';
import '../../src/mobile/mobile-wide.css';

Object.assign(window, { __TAURI_INTERNALS__: { invoke: async () => null } });
const client = { showAndTellStatus: async () => ({ phase: 'analyzing' }) } as never;
createRoot(document.getElementById('root')!).render(
  <ShowAndTellScreen client={client} projects={[{ id: 'p1', name: 'Freddai' }]} onOpenThread={() => {}} onBack={() => {}} />);
