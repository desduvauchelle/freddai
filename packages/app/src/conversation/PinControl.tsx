import { useEffect, useRef, useState } from 'react';
import { Pin } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import './PinControl.css';

/** State is owned by the caller; animate changes, never initial rendering. */
export function PinIcon({ pinned, size = 16 }: { pinned: boolean; size?: number }) {
  const previous = useRef(pinned);
  const [motion, setMotion] = useState<'in' | 'out' | undefined>();
  useEffect(() => {
    if (previous.current === pinned) return;
    previous.current = pinned;
    setMotion(pinned ? 'in' : 'out');
  }, [pinned]);
  return <span className="pin-glyph" data-pinned={pinned} data-motion={motion} onAnimationEnd={() => setMotion(undefined)} aria-hidden="true"><Pin size={size} /></span>;
}

export function PinControl({ pinned, onToggle, disabled, className = '', iconSize, noun = 'thread' }: { pinned: boolean; onToggle: (pinned: boolean) => void; disabled?: boolean; className?: string; iconSize?: number; /** What is being pinned, for the label: "Pin thread" by default. */ noun?: string }) {
  const label = `${pinned ? 'Unpin' : 'Pin'} ${noun}`;
  return <Button type="button" size="icon" variant="ghost" className={`pin-control ${className}`} disabled={disabled} aria-pressed={pinned} aria-label={label} title={label} onClick={() => onToggle(!pinned)}><PinIcon pinned={pinned} size={iconSize} /></Button>;
}
