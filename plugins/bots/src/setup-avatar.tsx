import { useRef, type CSSProperties } from 'react';
import { Icon, useAction } from './panel-parts.js';
import { avatarColors, avatarOutfits, type AvatarOutfit } from './bot-preferences.js';
import { outfitArt } from './setup-outfits.js';
import css from './setup.module.css';

export const mascots = [
  'A1', 'B1', 'D1', 'E1', 'F1', 'G1', 'H1', 'H2', 'I1', 'J1', 'K2', 'L2', 'M1', 'N1', 'O1', 'P3', 'Q1', 'R3', 'S2', 'T1',
];
export interface AvatarLook { avatarColor: string; avatarOutfit: AvatarOutfit }
const names: Record<AvatarOutfit, string> = {
  none: '无装扮', tie: '领带', detective: '侦探', 'hard-hat': '安全帽', reviewer: '审阅员',
  'night-shift': '夜班', artist: '艺术家', scientist: '科学家', party: '派对', security: '安保',
};
const entireTile = [0, 0, 128, 128] as const;
type Rect = readonly [number, number, number, number];

/** Percentages keep the cropped sprite aligned at any sidebar or picker size. */
function layer(outfit: Exclude<AvatarOutfit, 'none'>, [x, y, w, h]: Rect, [left, top, width, height]: Rect): CSSProperties {
  const [sw, sh] = outfitArt[outfit].sheet;
  return {
    position: 'absolute', left: 100 * left / 128 + '%', top: 100 * top / 128 + '%',
    width: 100 * width / 128 + '%', height: 100 * height / 128 + '%',
    backgroundImage: 'url("' + new URL('./mascots/outfits/' + outfit + '.webp', import.meta.url).href + '")',
    backgroundSize: (100 * sw / w) + '% ' + (100 * sh / h) + '%',
    backgroundPosition: (100 * x / (sw - w)) + '% ' + (100 * y / (sh - h)) + '%',
    backgroundRepeat: 'no-repeat',
  };
}

export function BotAvatar({ avatar, look, size = 22 }: { avatar: string; look?: { avatar?: string; avatarColor?: string | undefined; avatarOutfit?: AvatarOutfit | undefined } | undefined; size?: number }) {
  const style = { width: size, height: size, borderRadius: Math.round(size * .25), flexShrink: 0 };
  if (mascots.includes(avatar)) {
    const outfit = look?.avatarOutfit;
    const art = outfit && outfit !== 'none' && Object.hasOwn(outfitArt, outfit) ? outfitArt[outfit].layers[avatar] : undefined;
    const color = look?.avatarColor && /^#[0-9a-f]{6}$/.test(look.avatarColor) ? look.avatarColor : avatarColors[0];
    const dark = .2126 * parseInt(color.slice(1, 3), 16) + .7152 * parseInt(color.slice(3, 5), 16) + .0722 * parseInt(color.slice(5, 7), 16) < 116;
    return <span aria-hidden className={css.tile} style={{ ...style, backgroundColor: color }} data-dark={dark}>
      {art?.faceRect && outfit && outfit !== 'none' ? <i style={layer(outfit, art.faceRect, entireTile)} />
        : <img alt="" draggable={false} src={new URL('./mascots/' + avatar + '.webp', import.meta.url).href} />}
      {art && outfit && outfit !== 'none' && <i style={layer(outfit, art.rect, art.at)} />}
    </span>;
  }
  return avatar.startsWith('data:image/jpeg;base64,/9j/') ? <img alt="" draggable={false} src={avatar} style={style} />
    : <span aria-hidden style={{ ...style, display: 'inline-grid', placeItems: 'center', background: 'var(--aork-bg-subtle)', fontSize: Math.floor(.72 * size), overflow: 'hidden' }}>{avatar.length <= 32 && avatar || '🤖'}</span>;
}

// Re-encode a centre crop on the device. Source bytes and EXIF metadata never leave the browser.
async function cropPhoto(file: File) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024)
    throw new Error('请选择不超过 8 MiB 的 JPG、PNG 或 WebP 图片。');
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('此图片无法读取。'); });
  try {
    const canvas = document.createElement('canvas');
    const side = Math.min(bitmap.width, bitmap.height);
    canvas.width = canvas.height = 128;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('此设备无法处理头像。');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, 128, 128);
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 128, 128);
    const photo = canvas.toDataURL('image/jpeg', 0.85);
    if (!photo.startsWith('data:image/jpeg;base64,/9j/') || photo.length > 32 * 1024)
      throw new Error('头像转换失败，请换一张图片。');
    return photo;
  } finally { bitmap.close(); }
}

export function AvatarPicker({ avatar, choose, look, change, done, preparing }: {
  avatar: string; choose(id: string): void; look: AvatarLook; change(value: AvatarLook): void; done(): void; preparing(value: boolean): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const action = useAction();
  const upload = (file: File) => void action.run(async () => {
    preparing(true);
    try { choose(await cropPhoto(file)); } finally { preparing(false); }
  });
  return <div className={css.pictures} onPaste={event => {
    const file = event.clipboardData.files[0];
    if (file) { event.preventDefault(); upload(file); }
  }} onDragOver={event => event.preventDefault()} onDrop={event => {
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (file) upload(file);
  }}>
    <div className={css.avatars}>
      {mascots.map(id => <button key={id} type="button" aria-label={'头像 ' + id} aria-pressed={id === avatar} disabled={action.busy}
        onClick={() => choose(id)}><BotAvatar avatar={id} size={34} look={look} /></button>)}
    </div>
    {mascots.includes(avatar) && <>
      <div className={css.swatches}>
        {avatarColors.map(color => <button type="button" key={color} style={{ backgroundColor: color }}
          aria-label={'背景色 ' + color} aria-pressed={look.avatarColor === color}
          onClick={() => change({ ...look, avatarColor: color })}>{look.avatarColor === color && <Icon name="check" size={14} />}</button>)}
        <input type="color" aria-label="自定义背景色" value={look.avatarColor} onChange={event => change({ ...look, avatarColor: event.target.value })} />
      </div>
      <div className={css.outfits}>
        {avatarOutfits.map(outfit => <button type="button" key={outfit} aria-pressed={look.avatarOutfit === outfit}
          onClick={() => change({ ...look, avatarOutfit: outfit })}>
          <BotAvatar avatar={avatar} size={38} look={{ ...look, avatarOutfit: outfit }} />{names[outfit]}
        </button>)}
      </div>
    </>}
    <input ref={input} hidden type="file" aria-label="头像图片" accept="image/jpeg,image/png,image/webp" onChange={event => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) upload(file);
    }} />
    <div className={css.pictureTools}>
      <button type="button" className={css.ghost} disabled={action.busy} onClick={() => input.current?.click()}>
        {action.busy ? '正在处理…' : '上传图片'}
      </button>
      <span className={css.hint}>可拖放或粘贴，最大 8 MiB</span>
      <button type="button" disabled={action.busy} onClick={done}>完成</button>
    </div>
    {action.error && <p className={css.error} role="alert">{action.error}</p>}
  </div>;
}
