import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AorkError } from '@aork/sdk';
import type { RequestContext, ServerPluginContext } from '@aork/sdk/server';
import { randomToken } from './access.js';

const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const name = z.string().trim().min(1).max(64).regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const deviceSchema = z.object({ id: z.uuid(), name, issuedAt: z.number().int().positive() }).strict();
type Device = z.infer<typeof deviceSchema>;
const exchange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim'), invite: token, name }).strict(),
  z.object({ action: z.literal('poll'), id: z.uuid(), secret: token }).strict(),
]);
const management = z.discriminatedUnion('action', [
  z.object({ action: z.literal('listen'), address: z.ipv4().nullable() }).strict(),
  z.object({ action: z.literal('invite'), origin: z.string().max(512), preserveExisting: z.literal(true).optional() }).strict(),
  z.object({ action: z.enum(['approve', 'deny', 'revoke', 'cancel']), id: z.uuid() }).strict(),
]);
const hash = (value: string) => createHash('sha256').update(value).digest();
interface Invitation {
  id: string;
  origin: string;
  expiresAt: number;
  digest: Buffer;
  claim?: { name: string; id: string; code: string; secretDigest: Buffer; approved: boolean };
}
type Grants = {
  canManage: (request: RequestContext) => boolean;
  authenticated: (request: RequestContext) => boolean;
  devices: () => (Device & { expiresAt: number })[];
  revoke: (id: string) => void;
  issue: (request: RequestContext, device: Device) => void;
};

export function registerPairing(context: ServerPluginContext, grants: Grants) {
  // Invitations are process-local. Only a completed grant survives a restart.
  let current: Invitation | undefined;
  const active = () => {
    if (current && current.expiresAt <= Date.now()) current = undefined;
    return current;
  };
  const website = (request: RequestContext) => request.session.audience.startsWith('https:') ? request.session.audience : null;

  context.query('auth.devices', { access: 'authenticated', execute(request) {
    const listener = request.mobileListener;
    if (!listener || !grants.canManage(request)) return { canManage: false };
    const invite = active();
    const claim = invite?.claim;
    return {
      canManage: true, addresses: listener.addresses(), lan: listener.current()?.origin ?? null,
      https: website(request), ...(listener.primaryPin && { pinned: true }), devices: grants.devices(),
      invitation: invite ? { id: invite.id, expiresAt: invite.expiresAt, approved: !!claim?.approved } : null,
      pending: invite && claim && !claim.approved
        ? { id: claim.id, name: claim.name, code: claim.code, expiresAt: invite.expiresAt } : null,
    };
  } });

  context.command('auth.mobile', { access: 'authenticated', async execute(payload, request) {
    const listener = request.mobileListener;
    if (!listener || !grants.canManage(request)) throw new AorkError('PAIRING_FORBIDDEN', '请在电脑上管理手机接入。', 403);
    const parsed = management.safeParse(payload);
    if (!parsed.success) throw new AorkError('PAIRING_INVALID', '无效的设备管理操作。');
    const command = parsed.data;
    switch (command.action) {
      case 'listen':
        current = undefined;
        await listener.listen(command.address);
        break;
      case 'invite': {
        if (command.preserveExisting ? active() : active()?.claim) throw new AorkError('PAIRING_BUSY', '请先完成或取消当前配对。', 409);
        const lan = listener.current();
        if (command.origin !== website(request) && command.origin !== lan?.origin)
          throw new AorkError('PAIRING_ORIGIN', '请选择已开启的接入地址。', 403);
        const value = randomToken();
        const link = new URL(command.origin);
        const fragment = new URLSearchParams({ pair: value });
        if (lan?.origin === command.origin) fragment.set('pin', lan.pin);
        else if (listener.primaryPin) fragment.set('pin', listener.primaryPin);
        link.hash = fragment.toString();
        current = { id: randomUUID(), origin: command.origin, expiresAt: Date.now() + 300_000, digest: hash(value) };
        return { id: current.id, url: link.href, expiresAt: current.expiresAt };
      }
      case 'cancel':
        if (active()?.id === command.id) current = undefined;
        break;
      case 'revoke':
        grants.revoke(command.id);
        break;
      case 'approve':
      case 'deny': {
        const claim = active()?.claim;
        if (!claim || claim.id !== command.id || claim.approved)
          throw new AorkError('PAIRING_EXPIRED', '该请求已失效或处理完毕。', 409);
        if (command.action === 'approve') claim.approved = true;
        else current = undefined;
        break;
      }
    }
    return { ok: true };
  } });

  // One synchronous claim and one synchronous issuance. A second scanner cannot
  // displace a pending claimant, nor can the invitation itself collect a grant.
  return (request: RequestContext, payload: unknown) => {
    if (grants.authenticated(request)) throw new AorkError('ALREADY_AUTHORIZED', '此设备已登录。', 409);
    const parsed = exchange.safeParse(payload);
    const invite = active();
    const expired = () => new AorkError('PAIRING_EXPIRED', '邀请已失效或已被领取，请在电脑上重新生成。', 410);
    if (!parsed.success || !invite || invite.origin !== request.session.audience) throw expired();
    const input = parsed.data;
    if (input.action === 'claim') {
      if (invite.claim || !timingSafeEqual(hash(input.invite), invite.digest)) throw expired();
      const secret = randomToken();
      const id = randomUUID();
      const code = String(randomInt(1_000_000)).padStart(6, '0');
      invite.claim = { id, name: input.name, code, secretDigest: hash(secret), approved: false };
      return { id, secret, code, expiresAt: invite.expiresAt };
    }
    const claim = invite.claim;
    if (!claim || claim.id !== input.id || !timingSafeEqual(hash(input.secret), claim.secretDigest)) throw expired();
    if (!claim.approved) return { state: 'pending' };
    grants.issue(request, { id: claim.id, name: claim.name, issuedAt: Date.now() });
    current = undefined;
    return { state: 'authorized' };
  };
}
