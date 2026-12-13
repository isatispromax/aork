/** Orca's bundled mascots. Resolve only known local assets, never a URL supplied by a Bot. */
export const mascots = [
  'A1', 'B1', 'D1', 'E1', 'F1', 'G1', 'H1', 'H2', 'I1', 'J1', 'K2', 'L2', 'M1', 'N1', 'O1', 'P3', 'Q1', 'R3', 'S2', 'T1',
];

export function BotAvatar({ avatar, size = 22 }: { avatar: string; size?: number }) {
  const style = { width: size, height: size, borderRadius: Math.round(size * .25), flexShrink: 0 };
  return mascots.includes(avatar)
    ? <img alt="" draggable={false} src={new URL(`./mascots/${avatar}.webp`, import.meta.url).href} style={style} />
    : <span aria-hidden style={{ ...style, display: 'inline-grid', placeItems: 'center', background: 'var(--aork-bg-subtle)', fontSize: Math.floor(.72 * size), overflow: 'hidden' }}>{avatar || '🤖'}</span>;
}
