import { useEffect, useState } from 'react';
import { Button } from '@freddai/ui/components/button';
import type { BucketsFile } from '../../desktop/scout/types';
import type { OpenRouterStatus } from '../../openrouter-client';
import { checkOpenrouterModel, connectorsProvider, connectorsStatus, decisionModels, openrouterStatus, readBuckets } from './scout-client';
import { saveScoutSettings } from './buckets-edit';
import { useScoutLoad } from './use-scout-load';
import { errorMessage, type ScoutTabProps } from './types';

const NO_TOOLS = 'This model does not support tool calls. Scout triage needs them, so runs will fail.';
const KEY_ON_MAC = 'Set the key in Freddai on your Mac';
const PROVIDER_NAME: Record<string, string> = { composio: 'Composio', imap: 'IMAP', google: 'Google', apple_mail: 'Apple Mail', none: 'None' };
type Note = { kind: 'ok' | 'warn' | 'error'; text: string };

/** What the saved key means for the user, in the Mac's wording. */
export function keyLine(s: OpenRouterStatus): string {
  if (!s.configured) return 'No key set';
  if (s.verified === false) return `Key rejected${s.error ? `: ${s.error}` : ''}`;
  return s.verified === true ? 'Key set and verified' : 'Key set, not verified yet';
}

/** One model setting: the saved value, an editor with a Save button, and the result of checking it with the Mac first. */
function ModelField({ label, value, disabled, options, check, onSave }: {
  label: string; value: string; disabled: boolean; options?: { id: string; name: string }[]; check: (value: string) => Promise<Note | undefined>; onSave: (value: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>();
  useEffect(() => setDraft(value), [value]);
  const save = async () => {
    setBusy(true); setNote(undefined);
    try {
      const slug = draft.trim();
      const verdict = slug ? await check(slug) : undefined;
      if (verdict?.kind === 'error') { setNote(verdict); return; }
      await onSave(slug);
      setNote(verdict ?? { kind: 'ok', text: slug ? 'Saved' : 'Turned off' });
    } catch (e) { setNote({ kind: 'error', text: errorMessage(e) }); }
    finally { setBusy(false); }
  };
  const dirty = draft.trim() !== value;
  return <div className="companion-scout-model">
    {options
      ? <label className="companion-scout-field">{label}<select value={draft} disabled={disabled || busy} onChange={e => setDraft(e.target.value)}>
          <option value="">Off</option>
          {options.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          {draft && !options.some(m => m.id === draft) && <option value={draft}>{draft}</option>}
        </select></label>
      : <label className="companion-scout-field">{label}<input type="text" value={draft} spellCheck={false} placeholder="vendor/model-name" disabled={disabled || busy} onChange={e => setDraft(e.target.value)} /></label>}
    <Button type="button" variant="outline" disabled={disabled || busy || !dirty} onClick={() => void save()}>{busy ? 'Checking…' : `Save ${label.toLowerCase()}`}</Button>
    {note && (note.kind === 'error' ? <p role="alert" className="companion-scout-error">{note.text}</p> : <p role="status" className="companion-scout-note">{note.text}</p>)}
  </div>;
}

/**
 * Body of the "Scout" group in Settings: the way into Scout, the two Scout models (editable), and the OpenRouter key and mail connection
 * (read-only: keys and sign-ins stay on the Mac). Scout's notification switches live in the Mac's own settings; no phone operation reaches them.
 */
export function ScoutSettingsGroup({ client, onOpenScout }: ScoutTabProps & { onOpenScout: () => void }) {
  const status = useScoutLoad(() => openrouterStatus(client), [client]);
  const file = useScoutLoad(() => readBuckets(client), [client]);
  const keyUsable = status.status === 'ready' && status.data.configured && status.data.verified !== false;
  const models = useScoutLoad(() => (keyUsable ? decisionModels(client) : Promise.resolve(undefined)), [client, keyUsable]);
  const mail = useScoutLoad(async () => ({ provider: (await connectorsProvider(client)).provider, status: await connectorsStatus(client) }), [client]);
  const [saved, setSaved] = useState<BucketsFile>();
  const settings = (saved ?? (file.status === 'ready' ? file.data : undefined))?.settings;
  const checkAgent = async (slug: string): Promise<Note> => {
    const r = await checkOpenrouterModel(client, slug);
    if (!r.ok) return { kind: 'error', text: r.error || `Model "${slug}" was not found on OpenRouter.` };
    return r.supportsTools ? { kind: 'ok', text: 'Model found' } : { kind: 'warn', text: NO_TOOLS };
  };
  const checkClassifier = async (slug: string): Promise<Note | undefined> => {
    const r = await checkOpenrouterModel(client, slug, 'decisions');
    return r.ok ? undefined : { kind: 'error', text: r.error || `Model "${slug}" was not found on OpenRouter.` };
  };
  const saveSetting = (field: 'openrouterModel' | 'classifierModel') => async (value: string) => { setSaved(await saveScoutSettings(client, { [field]: value })); };

  return <div className="companion-scout-settings">
    <Button variant="outline" onClick={onOpenScout}>Sources and workspaces</Button>

    <section aria-label="Scout models">
      <h4>Scout models</h4>
      {file.status === 'loading' && <p role="status" className="companion-scout-note">Loading…</p>}
      {file.status === 'error' && <p role="alert" className="companion-scout-error">{file.error}</p>}
      {file.status === 'ready' && <>
        <ModelField label="Agent model" value={settings?.openrouterModel ?? ''} disabled={!keyUsable} check={checkAgent} onSave={saveSetting('openrouterModel')} />
        <ModelField label="Classifier model" value={settings?.classifierModel ?? ''} disabled={!keyUsable} options={models.status === 'ready' ? models.data ?? [] : []} check={checkClassifier} onSave={saveSetting('classifierModel')} />
        {models.status === 'error' && <p role="alert" className="companion-scout-error">Could not load OpenRouter decision models: {models.error}</p>}
      </>}
    </section>

    <section aria-label="OpenRouter key">
      <h4>OpenRouter key</h4>
      {status.status === 'loading' && <p role="status" className="companion-scout-note">Checking the saved key…</p>}
      {status.status === 'error' && <p role="alert" className="companion-scout-error">{status.error}</p>}
      {status.status === 'ready' && <>
        <p role="status" data-testid="openrouter-key">{keyLine(status.data)}</p>
        {!status.data.configured && <p className="companion-scout-note">{KEY_ON_MAC}</p>}
        {status.data.configured && status.data.verified === false && <p className="companion-scout-note">Replace the key in Freddai on your Mac.</p>}
        {status.data.configured && status.data.error && status.data.verified !== false && <p role="alert" className="companion-scout-error">{status.data.error}</p>}
      </>}
    </section>

    <section aria-label="Mail connection">
      <h4>Mail connection</h4>
      {mail.status === 'loading' && <p role="status" className="companion-scout-note">Loading…</p>}
      {mail.status === 'error' && <p role="alert" className="companion-scout-error">{mail.error}</p>}
      {mail.status === 'ready' && <>
        <p data-testid="mail-provider">{PROVIDER_NAME[mail.data.provider] ?? mail.data.provider} · {mail.data.status.configured ? (mail.data.status.verified === false ? 'Not working' : 'Connected') : 'Not connected'}</p>
        {mail.data.status.error && <p role="alert" className="companion-scout-error">{mail.data.status.error}</p>}
        <p className="companion-scout-note">Change this in Freddai on your Mac.</p>
      </>}
    </section>
  </div>;
}
