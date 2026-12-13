import { afterEach, expect, test, vi } from 'vitest';
import type { RequestContext, ResourceRegistration, ServerPluginContext } from '@aork/sdk/server';
import type { UiRuntime } from '@aork/sdk/client';
import type { WorkspaceService } from '@aork/contracts/workspace';
import { deviceAttachmentSchema, INPUT_LIMITS } from '@aork/contracts/input';
import { captureInput } from '../plugins/sessions/src/input.ts';
import { registerDeviceUploads } from '../plugins/sessions/src/device-uploads.ts';
import { uploadDeviceAttachment } from '../plugins/sessions/src/device-attachment.ts';
import { readFirstSend, updateFirstSendState } from '../plugins/sessions/src/first-send.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fixture() {
  let resource!: ResourceRegistration;
  const workspaces = { requireWorkspace: vi.fn(() => ({ directory: '/workspace' })) } as unknown as WorkspaceService;
  const context = {
    resource(name: string, value: ResourceRegistration) {
      expect(name).toBe('sessions.attachment');
      resource = value;
    },
    effect: vi.fn(),
  } as unknown as ServerPluginContext;
  const read = registerDeviceUploads(context, workspaces);
  const workspaceId = crypto.randomUUID();
  async function upload(bytes = Buffer.from('Hello'), filename = 'file.txt', kind = 'text') {
    const result = await resource.write!({ workspaceId, filename, kind }, bytes, { identity: 'reader' } as RequestContext);
    return deviceAttachmentSchema.parse(JSON.parse(Buffer.from(result.bytes).toString()));
  }
  return { read, upload, workspaceId, workspaces, resource };
}

const negotiated = { revision: 1, prompt: { image: true, audio: false, embeddedContext: true }, configOptions: [] };

test('device attachments are captured without a workspace write, scoped to the owner, workspace, kind and filename', async () => {
  const { read, upload, workspaceId, workspaces, resource } = fixture();
  expect(resource.maxBytes).toBe(INPUT_LIMITS.attachmentBytes);
  const ref = await upload();
  expect(() => read('other', workspaceId, ref)).toThrow();
  expect(() => read('reader', crypto.randomUUID(), ref)).toThrow();
  expect(() => read('reader', workspaceId, { ...ref, kind: 'audio' })).toThrow();
  expect(() => read('reader', workspaceId, { ...ref, filename: 'other.txt' })).toThrow();
  await expect(upload(Buffer.from('path'), '../file.txt')).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
  await expect(upload(Buffer.alloc(0))).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
  await expect(upload(Buffer.alloc(INPUT_LIMITS.attachmentBytes + 1))).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
  const result = await captureInput(workspaces, undefined, 'reader', workspaceId, 'review', [ref], negotiated, read);
  expect(result.attachments[0]).toMatchObject({ ...ref, size: 5 });
  expect(result.content[1]).toMatchObject({ type: 'resource', resource: { text: 'Hello' } });
  vi.useFakeTimers();
  vi.advanceTimersByTime(3_600_001);
  expect(() => read('reader', workspaceId, ref)).toThrow();
  expect(result.content[1]).toMatchObject({ type: 'resource', resource: { text: 'Hello' } });
});

test('mobile chooser shrinks large photos before upload and rejects invalid text locally', async () => {
  const { workspaceId, resource, read } = fixture();
  const write = vi.fn((name: string, params: Readonly<Record<string, string>>, bytes: Uint8Array) => {
    expect(name).toBe('sessions.attachment');
    return resource.write!(params, bytes, { identity: 'reader' } as RequestContext);
  });
  const runtime = { resource: write } as unknown as UiRuntime;
  const close = vi.fn();
  vi.stubGlobal('createImageBitmap', async () => ({ width: 4000, height: 3000, close }));
  const sizes: number[][] = [];
  const canvas = {
    width: 0, height: 0,
    getContext: () => ({ fillRect: vi.fn(), drawImage: vi.fn() }),
    toBlob(done: (blob: Blob) => void, type: string) {
      sizes.push([this.width, this.height]);
      done(new Blob([new Uint8Array(this.width > 1450 ? INPUT_LIMITS.attachmentBytes + 1 : 1024)], { type }));
    },
  };
  vi.stubGlobal('document', { createElement: () => canvas });
  const photo = new File([new Uint8Array(2_000_000)], 'photo.webp', { type: 'image/webp' });
  const ref = await uploadDeviceAttachment(runtime, workspaceId, photo, 'image');
  expect(ref.filename).toBe('photo.jpg');
  expect(sizes).toEqual([[1920, 1440], [1440, 1080]]);
  expect(close).toHaveBeenCalledOnce();
  expect(read('reader', workspaceId, ref)).toHaveLength(1024);
  const binary = new File([new Uint8Array([0xff])], 'test.txt');
  await expect(uploadDeviceAttachment(runtime, workspaceId, binary, 'text')).rejects.toThrow('UTF-8');
  expect(write).toHaveBeenCalledOnce();
});

test('uploaded photos are subject to the same negotiated input, format, and byte checks', async () => {
  const { read, upload, workspaceId, workspaces } = fixture();
  const fake = await upload(Buffer.from('not image data'), 'bad.jpg', 'image');
  const bytes = Buffer.alloc(INPUT_LIMITS.attachmentBytes);
  bytes.set([255, 216, 255]);
  const photo = await upload(bytes, 'phone.jpg', 'image');
  const capture = (files: typeof photo[], supported = true) => captureInput(workspaces, undefined, 'reader', workspaceId, 'review', files,
    { ...negotiated, prompt: { ...negotiated.prompt, image: supported } }, read);
  await expect(capture([fake])).rejects.toMatchObject({ code: 'RUN_INPUT_FORMAT_UNSUPPORTED' });
  await expect(capture([photo], false)).rejects.toMatchObject({ code: 'RUN_INPUT_UNSUPPORTED' });
  await expect(capture([photo, photo])).rejects.toMatchObject({ code: 'RUN_INPUT_TOO_LARGE' });
  expect((await capture([photo])).content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg', data: bytes.toString('base64') });
});

test('reload between first-send dispatch and receipt leaves the original command paused', () => {
  const values = new Map<string, string>();
  vi.stubGlobal('sessionStorage', { getItem: (key:string) => values.get(key), setItem: (key:string, value:string) => values.set(key, value) });
  const id = crypto.randomUUID();
  const first = { text: 'review', attachments: [], configuration: { options: {} }, startCommandId: crypto.randomUUID(), sendCommandId: crypto.randomUUID() };
  updateFirstSendState('reader', id, { first, stage: 'sending' });
  expect(readFirstSend('reader', id)).toEqual({ ...first, paused: true });
});
