import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { GlobalSearch } from '../../src/search/GlobalSearch';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
const projects = [{ id: 'p', name: 'Freddai' }, { id: 'q', name: 'Website' }];
const threads = Array.from({ length: 40 }, (_, i) => ({ id: String(i), title: i ? `Conversation ${i}` : 'Add global search', project: i % 2 ? 'q' : 'p', status: 'done', updated: 40 - i }));
function Fixture() { const [open, setOpen] = useState(false); const [chosen, setChosen] = useState(''); return <><button onClick={() => setOpen(true)}>Global search</button><output>{chosen}</output><GlobalSearch open={open} onOpenChange={setOpen} projects={projects} threads={threads} onSelect={r => setChosen(`${r.kind}:${r.id}`)} /></>; }
createRoot(document.getElementById('root')!).render(<Fixture />);
