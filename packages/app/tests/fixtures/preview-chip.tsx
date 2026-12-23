import { createRoot } from 'react-dom/client';
import { MessageMarkdown } from '../../src/conversation/MessageMarkdown';
import { PreviewContext, PreviewExternalContext } from '../../src/conversation/localhostPreview';
import '@freddai/ui/styles.css';
// Fake hosts record their calls on window so the browser test can assert on them. `?mac=1` makes the external open report where:'mac'; `?fail=1` rejects it.
const q = new URLSearchParams(location.search);
const w = window as unknown as { __preview: string[]; __external: string[] };
w.__preview = []; w.__external = [];
const text = 'Two pages are running: http://localhost:5020/author/6b21bc0b5584d93b217f0333 and http://localhost:5020/host-new/7UHC9L?page=questions';
createRoot(document.getElementById('root')!).render(
  <PreviewContext.Provider value={async url => { w.__preview.push(url); }}>
    <PreviewExternalContext.Provider value={async url => { w.__external.push(url); if (q.get('fail')) throw 'external_open_failed'; return { where: q.get('mac') ? 'mac' : 'device' }; }}>
      <div style={{ padding: 12 }}><MessageMarkdown text={text} /></div>
    </PreviewExternalContext.Provider>
  </PreviewContext.Provider>);
