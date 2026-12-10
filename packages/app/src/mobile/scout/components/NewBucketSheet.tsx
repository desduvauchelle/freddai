import type { BucketTemplate } from '../buckets-edit';
import { ScoutFormSheet } from './ScoutFormSheet';

/** "New bucket": a blank bucket or one of the Mac's starter templates. Either opens the same editor. */
export function NewBucketSheet({ templates, onBlank, onTemplate, onClose }: { templates: BucketTemplate[]; onBlank: () => void; onTemplate: (t: BucketTemplate) => void; onClose: () => void }) {
  return <ScoutFormSheet open onClose={onClose} title="New bucket" description="Start from a template or from scratch.">
    <ul className="companion-scout-list">
      <li><button type="button" className="companion-scout-row" onClick={onBlank}><span className="companion-scout-row-main"><span className="companion-scout-row-title">Blank bucket</span><span className="companion-scout-row-sub">Choose the inboxes, rules and steps yourself.</span></span></button></li>
      {templates.map(t => <li key={t.key}><button type="button" className="companion-scout-row" onClick={() => onTemplate(t)}><span className="companion-scout-row-main"><span className="companion-scout-row-title">{t.bucket.name}</span><span className="companion-scout-row-sub">{t.bucket.description}</span></span></button></li>)}
    </ul>
  </ScoutFormSheet>;
}
