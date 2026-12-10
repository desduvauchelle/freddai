import { Switch } from '@freddai/ui/components/switch';

/** A labelled switch whose whole row is the 44pt touch target. */
export function SwitchRow({ label, hint, checked, onChange, disabled }: { label: string; hint?: string; checked: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  return <label className="companion-scout-switch-row">
    <span><span className="companion-scout-row-title">{label}</span>{hint && <span className="companion-scout-row-sub">{hint}</span>}</span>
    <Switch checked={checked} disabled={disabled} aria-label={label} onCheckedChange={onChange} />
  </label>;
}
