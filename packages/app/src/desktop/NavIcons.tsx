// Full-colour sidebar tab icons in the dormouse mascot's palette (cinnamon fur, cream, dark-brown outline).
// Hand-authored, no external assets, so they read on light and dark themes alike (the outline is light and warm).
const OUTLINE = "#4A3320";

interface NavIconProps { size?: number }

/** Cosy little house: cinnamon roof, cream walls, lit window, round-topped door. */
export function DashboardNavIcon({ size = 15 }: NavIconProps) {
  return (
    <svg className="nav-icon" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <g stroke={OUTLINE} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
        <rect x="21" y="5" width="4.5" height="8" rx="1" fill="#925F39" />
        <path d="M6 15 V26 Q6 28 8 28 H24 Q26 28 26 26 V15 Z" fill="#FFF0D5" />
        <path d="M2.5 16.5 L16 4.5 L29.5 16.5 Q30 17.8 28.6 17.8 H3.4 Q2 17.8 2.5 16.5 Z" fill="#C98F58" />
        <path d="M13 28 V22.5 Q13 20.5 15 20.5 H17 Q19 20.5 19 22.5 V28 Z" fill="#8A5A36" />
        <rect x="8.5" y="19.5" width="3.2" height="3.2" rx="0.8" fill="#FFD36B" strokeWidth="1.4" />
        <rect x="20.3" y="19.5" width="3.2" height="3.2" rx="0.8" fill="#FFD36B" strokeWidth="1.4" />
      </g>
    </svg>
  );
}
