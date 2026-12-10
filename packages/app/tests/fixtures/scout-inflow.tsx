// Offline fixture for Scout inflow check + all clear. ?view=inflow (default) | allclear; ?theme=dark; ?w=820
import { createRoot } from 'react-dom/client';
import { InflowCheck } from '../../src/desktop/scout/inflow/InflowCheck';
import { AllClear } from '../../src/desktop/scout/inflow/AllClear';
import { NOW, finishedCheck, testCheck, testState } from '../../src/desktop/scout/inflow/test-state';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
const noop = () => {};
const page = { minHeight: '100vh', background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui, sans-serif' } as const;
createRoot(document.getElementById('root')!).render(<div style={page}>{q.get('view') === 'allclear'
  ? <AllClear state={testState} check={finishedCheck} now={NOW} onGoOverview={noop} onReviewBuckets={noop} onUndoRule={noop} onCreateSuggestedBucket={noop} onDismissSuggestion={noop} onOpenItem={noop} />
  : <InflowCheck state={testState} now={NOW} check={testCheck} onOpenItem={noop} onDecision={noop} onGroupAction={noop} onToggleFollowThrough={noop} onOpenBucket={noop} onEditBucket={noop} onFinish={noop} />}</div>);
