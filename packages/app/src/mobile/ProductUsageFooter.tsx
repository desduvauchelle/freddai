import { useState } from 'react';
import type { CompanionProductUsage } from './companion';
import { UsageRing } from '../desktop/UsageRing';
import { productUsageCards } from './product-usage';

export function ProductUsageFooter({ products }: { products?: CompanionProductUsage[] }) {
  const [expanded, setExpanded] = useState(false);
  const cards = productUsageCards(products);
  if (!cards.length) return null;
  return <footer className="companion-product-usage" aria-label="Product usage">
    <div className="companion-usage-heading"><strong>Usage</strong><button type="button" aria-expanded={expanded} aria-controls="companion-usage-details" onClick={() => setExpanded(v => !v)}>{expanded ? 'Hide details' : 'Details'} <span aria-hidden="true">{expanded ? '⌃' : '⌄'}</span></button></div>
    <div className="companion-usage-grid">{cards.map(card => <div className="companion-usage-card" key={card.id}>
      <div className="companion-usage-identity"><strong>{card.product}</strong><span>{card.name}</span></div>
      <div className="companion-usage-summary"><UsageRing remaining={card.remaining} color={card.color} stale={card.stale}/><span>{card.summary}</span></div>
    </div>)}</div>
    {expanded && <div id="companion-usage-details">{cards.map(card => <p key={card.id}>{card.details}</p>)}</div>}
  </footer>;
}
