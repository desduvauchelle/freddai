import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppleMailPanel } from '../../src/desktop/AppleMail';
import { createFakeAppleMailApi } from '../../src/apple-mail-client';
import '@freddai/ui/styles.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/themes-tweakcn.css';

document.documentElement.dataset.freddaiTheme = 'neutral';
document.documentElement.dataset.freddaiAppearance = 'dark';
document.documentElement.classList.add('dark');

const api = createFakeAppleMailApi({ enabled: true, access: 'granted', accounts: 2 });
createRoot(document.getElementById('root')!).render(<main className="dev-app capture-panel bg-background text-foreground" style={{ minHeight: '100vh', boxSizing: 'border-box', maxWidth: 720, margin: 'auto', padding: 24, display: 'block' }}><AppleMailPanel api={api} native /></main>);
