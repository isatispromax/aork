import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AorkError } from '@aork/sdk';
import type { ServerPluginContext } from '@aork/sdk/server';
import { deviceAttachmentSchema, INPUT_LIMITS } from '@aork/contracts/input';
import type { WorkspaceService } from '@aork/contracts/workspace';

type DeviceAttachment = z.infer<typeof deviceAttachmentSchema>;
const parameters = deviceAttachmentSchema.omit({ uploadedAttachmentId: true }).extend({ workspaceId: z.uuid() });
const lifetime = 60 * 60 * 1000;
const capacity = 64; // At most 8 MiB per Host, including abandoned drafts.

/** Separate staging from the workspace filesystem. A Run can own a Workspace while the
 * user prepares another input. Only accepted inputs become part of the durable queue. */
export function registerDeviceUploads(context: ServerPluginContext, workspaces: WorkspaceService) {
  const uploads = new Map<string, {
    principal: string; workspaceId: string; reference: DeviceAttachment; bytes: Uint8Array; expires: number;
  }>();
  const sweep = () => {
    const now = Date.now();
    for (const [id, upload] of uploads) if (upload.expires <= now) uploads.delete(id);
  };
  context.effect(() => {
    const timer = setInterval(sweep, 60_000);
    timer.unref();
    return () => { clearInterval(timer); uploads.clear(); };
  });
  context.resource('sessions.attachment', {
    maxBytes: INPUT_LIMITS.attachmentBytes,
    write(params, bytes, request) {
      const input = parameters.safeParse(params);
      if (!input.success || !bytes.length || bytes.length > INPUT_LIMITS.attachmentBytes) throw new AorkError('INVALID_PAYLOAD', '请检查附件名称和内容。', 400);
      const { workspaceId, filename, kind } = input.data;
      workspaces.requireWorkspace(workspaceId);
      sweep();
      if (uploads.size >= capacity) throw new AorkError('ATTACHMENT_CAPACITY', '临时附件空间已满，请稍后重试。', 429);
      const reference = { uploadedAttachmentId: randomUUID(), filename, kind };
      uploads.set(reference.uploadedAttachmentId, { principal: request.identity!, workspaceId, reference, bytes, expires: Date.now() + lifetime });
      return { bytes: Buffer.from(JSON.stringify(reference)), mediaType: 'application/json' };
    },
  });
  return (principal: string, workspaceId: string, item: DeviceAttachment) => {
    const upload = uploads.get(item.uploadedAttachmentId);
    if (!upload || upload.expires <= Date.now() || upload.principal !== principal || upload.workspaceId !== workspaceId
      || upload.reference.filename !== item.filename || upload.reference.kind !== item.kind) {
      throw new AorkError('ATTACHMENT_UNAVAILABLE', '临时附件已失效或不属于此工作区，请移除后重新选择。', 409);
    }
    return upload.bytes;
  };
}
