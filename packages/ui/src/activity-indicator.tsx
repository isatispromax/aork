/** Pair the decorative indicator with a visible status or an accessible label. */
export function ActivityIndicator({ size = 14 }: { size?: number }) {
  return <svg aria-hidden="true" data-activity-indicator="" width={size} height={size} viewBox="0 0 16 16" fill="none">
    <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeOpacity=".24" />
    <g data-aork-orbit="outer" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5">
      <path d="M8 1.75a6.25 6.25 0 0 1 6.25 6.25" />
      <path d="M8 14.25a6.25 6.25 0 0 1-5.4-3.1" opacity=".55" />
    </g>
    <path data-aork-orbit="inner" d="M4.25 8a3.75 3.75 0 0 1 3.75-3.75" stroke="currentColor" strokeLinecap="round" strokeWidth="1.25" />
    <circle cx="8" cy="8" r="1" fill="currentColor" />
  </svg>;
}
