import { deviceAttachmentSchema, INPUT_LIMITS } from '@aork/contracts/input';
import type { AttachmentReference } from '@aork/contracts/input';
import type { UiRuntime } from '@aork/sdk/client';

const limit = INPUT_LIMITS.attachmentBytes;

/** Re-encode photos locally, removing GPS/EXIF data. Preserve transparency on
 * small PNGs. Larger images progressively trade dimensions for readability. */
async function encodePhoto(file: File) {
  if (file.size > 32 * 1024 * 1024) throw new Error('原图不能超过 32 MiB。');
  const image = await createImageBitmap(file).catch(() => { throw new Error('无法读取图片，请选择 PNG 或 JPEG。'); });
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('当前设备无法处理图片。');
    const edge = Math.max(image.width, image.height);
    for (let size = Math.min(1920, edge); ; size = Math.floor(size * 0.75)) {
      canvas.width = Math.max(1, Math.round(image.width * size / edge));
      canvas.height = Math.max(1, Math.round(image.height * size / edge));
      const encode = (type: string) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, 0.82));
      if (file.type === 'image/png' && size === edge) {
        context.drawImage(image, 0, 0);
        const png = await encode('image/png');
        if (png && png.size <= limit) return { blob: png, extension: '.png' };
      }
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const jpeg = await encode('image/jpeg');
      if (jpeg && jpeg.size <= limit) return { blob: jpeg, extension: '.jpg' };
      if (size <= 256) throw new Error('图片压缩失败，请选择较小的图片。');
    }
  } finally { image.close(); }
}

export async function uploadDeviceAttachment(runtime: UiRuntime, workspaceId: string, file: File, kind: AttachmentReference['kind']) {
  if (!file.size) throw new Error('请选择非空文件。');
  let filename = file.name.trim() || 'attachment';
  let blob: Blob = file;
  if (kind === 'image') {
    const photo = await encodePhoto(file);
    filename = filename.replace(/\.[^.]*$/, '').slice(0, 175) + photo.extension;
    blob = photo.blob;
  }
  if (blob.size > limit) throw new Error('每个附件最多 128 KiB。');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (kind === 'text') {
    try { if (new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\0')) throw new Error(); }
    catch { throw new Error('请选择 UTF-8 文本文件。'); }
  }
  const result = await runtime.resource('sessions.attachment', { workspaceId, filename, kind }, bytes);
  return deviceAttachmentSchema.parse(JSON.parse(new TextDecoder().decode(result.bytes)));
}
