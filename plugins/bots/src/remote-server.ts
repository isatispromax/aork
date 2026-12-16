import { randomUUID } from 'node:crypto';
import { AorkError } from '@aork/sdk';
import { z } from 'zod';
import { changed, events, requireBot } from './jobs.js';
import { unsettled } from './persistence/repository.js';
import type { BotServices } from './services.js';
import type { RemoteAsk, RemoteMember } from './remote-types.js';
import { claimPeer, type PeerConnection } from './remote-transport.js';
import { sameMembership } from './group-delivery.js';

const id = z.uuid();
const peer = z.strictObject({ host: z.string().max(512) });
const alias = z.string().trim().min(1).max(60).regex(/^[^@\p{Cc}\p{Cf}]+$/u)
  .refine(value => !/^(?:所有人|everyone)$/i.test(value));
const unavailable = () => new AorkError('BOT_PEER_OFFLINE', '远程工作台未连接，请重新配对。', 409);
const key = (principal: string, host: string) => JSON.stringify([principal, host]);
const awaiting = (ask: RemoteAsk) => ask.status === 'pending' || ask.status === 'running';
const failed = (error: string) => ({ status: 'failed' as const, error });
type Pending = { principal: string; groupId: string; postId: string; askId: string };

/** The receiving Host has already authenticated the paired device. Only these narrow
 * reads and writes are used by the peer. Keep local history, items and tools out. */
function registerInbox({ context, api, register, store, jobs }: BotServices) {
  context.query('bots.peerList', { access: 'authenticated', execute({ identity }) {
    const roster = store.load(identity!);
    return { bots: roster.enabled ? roster.bots.map(({ id, name, avatar, paused }) =>
      ({ id, name, avatar: avatar.length <= 32 ? avatar : 'A1', paused })) : [] };
  } });
  register('peerAsk', z.strictObject({ botId: id, text: z.string().trim().min(1).max(4000) }),
    z.strictObject({ jobId: id }), ({ botId, text }, { principal, tx, roster }) => {
      const bot = requireBot(roster, botId, true);
      const job = jobs.enqueue(tx, principal, bot, '跨工作台群聊 · ' + text.slice(0, 40),
        '这是来自已配对工作台的群消息。回答会回到该群，请勿泄露私有信息或密钥。\n' + text, { peer: true });
      return { jobId: job.id };
    });
  context.snapshot('bots.peerResult', {
    maxBytes: 64 * 1024,
    read(parameters, request, tx) {
      const { jobId } = z.strictObject({ jobId: id }).parse(parameters);
      const principal = request.identity!;
      const job = store.job(principal, jobId, tx);
      if (!job?.peer) throw new AorkError('BOT_PEER_MISSING', '找不到这个远程请求。', 404);
      requireBot(store.load(principal, tx), job.botId, true);
      if (unsettled(job)) return { status: 'running' };
      const turn = job.status === 'completed' && job.turnId && api.readTurn(principal, job.sessionId, job.turnId, tx);
      return turn && turn.turn.state === 'completed' ? { status: 'completed', reply: turn.reply.slice(-8000) } : failed('远程任务未完成，请在对方工作台检查。');
    },
  });
}

export function registerRemotes(services: BotServices, claim = claimPeer) {
  const { context, register, change, store } = services;
  registerInbox(services);
  const controller = new AbortController();
  const claims = new Map<string, Awaited<ReturnType<typeof claimPeer>>>();
  const peers = new Map<string, PeerConnection>();
  let drained = false;
  const working = new Map<string, Promise<void>>();
  const expired = () => new AorkError('BOT_PAIRING_EXPIRED', '请重新粘贴有效的工作台邀请。', 409);
  const get = (principal: string, host: string) => {
    const connection = peers.get(key(principal, host));
    if (!connection) throw unavailable();
    return connection;
  };
  // No invitation, cookie, CSRF token or polling secret in command receipts or snapshots.
  context.command('bots.pairRemote', { access: 'authenticated', async execute(input, request) {
    const principal = request.identity!;
    const parsed = z.strictObject({ link: z.string().trim().min(1).max(2048) }).safeParse(input);
    if (!parsed.success || !store.load(principal).enabled) throw expired();
    const pending = await claim(parsed.data.link, controller.signal);
    claims.set(principal, pending);
    return { host: pending.origin, code: pending.code, expiresAt: pending.expiresAt };
  } });
  context.command('bots.confirmRemote', { access: 'authenticated', async execute(input, request) {
    const principal = request.identity!;
    const pending = claims.get(principal);
    const { code } = z.strictObject({ code: z.string().regex(/^\d{6}$/) }).parse(input);
    if (!pending || pending.code !== code || pending.expiresAt <= Date.now()) throw expired();
    const connection = await pending.poll();
    if (!connection) return { pending: true };
    const address = key(principal, connection.origin);
    // Two windows can await the same poll. The second must not revoke the winner's session.
    if (peers.get(address) === connection) return { pending: false, host: connection.origin };
    if (claims.get(principal) !== pending || controller.signal.aborted || !store.load(principal).enabled) {
      await connection.close().catch(() => {});
      throw expired();
    }
    claims.delete(principal);
    const old = peers.get(address);
    if (old) offline(principal, connection.origin);
    peers.set(address, connection);
    drained = false;
    if (old) void old.close().catch(() => {});
    return { pending: false, host: connection.origin };
  } });
  context.command('bots.remoteList', { access: 'authenticated', async execute(input, request) {
    const { host } = peer.parse(input);
    return { bots: await get(request.identity!, host).list() };
  } });
  context.query('bots.connectedPeers', { access: 'authenticated', execute({ identity }) {
    return { hosts: [...peers.values()].filter(c => peers.get(key(identity!, c.origin)) === c).map(c => c.origin) };
  } });
  async function prepare({ host, targetId }: { host: string; targetId: string }, principal: string) {
    const connection = get(principal, host);
    const target = (await connection.list()).find(bot => bot.id === targetId);
    if (!target || target.paused) throw unavailable();
    return { connection, target };
  }
  register('addRemote', peer.extend({ targetId: id, name: alias }), z.strictObject({ id }),
    ({ host, name, targetId }, { roster, principal }, { connection, target }) => {
      if (!roster.enabled || connection !== get(principal, host)) throw unavailable();
      const list = roster.remotes ??= [];
      const existing = list.find(r => r.host === host && r.targetId === targetId);
      if ([...roster.bots, ...list].some(item => item.id !== existing?.id && item.name.toLowerCase() === name.toLowerCase()))
        throw new AorkError('BOT_NAME_TAKEN', '名称已被使用，请设置不同的群聊名称。', 409);
      const member: RemoteMember = {
        id: existing?.id ?? randomUUID(), binding: randomUUID(), targetId, name, host, avatar: target.avatar.length <= 32 ? target.avatar : 'A1', paused: false,
      };
      if (existing) {
        Object.assign(existing, member);
        for (const group of roster.groups) if (group.memberIds.includes(member.id)) {
          group.revision = (group.revision ?? 0) + 1;
          (group.memberKeys ??= {})[member.id] = randomUUID();
        }
      } else list.push(member);
      return { id: member.id };
    }, prepare);
  change('removeRemote', z.strictObject({ id }), ({ id }, { roster }) => {
    roster.remotes = roster.remotes?.filter(m => m.id !== id) ?? [];
    for (const group of roster.groups) if (group.memberIds.includes(id)) {
      group.memberIds = group.memberIds.filter(memberId => memberId !== id);
      if (group.memberKeys) delete group.memberKeys[id];
      group.revision = (group.revision ?? 0) + 1;
    }
  });
  function offline(principal: string, host?: string) {
    context.transactions.run(tx => {
      const roster = store.load(principal, tx);
      const members = roster.remotes?.filter(r => !host || r.host === host) ?? [];
      if (members.some(m => !m.paused)) {
        for (const member of members) member.paused = true;
        store.save(tx, principal, roster);
        context.publishEvents(tx, principal, changed('remotes'), events);
      }
    });
  }
  context.command('bots.disconnectRemote', { access: 'authenticated', async execute(input, request) {
    const { host } = peer.parse(input);
    const principal = request.identity!;
    const connection = get(principal, host);
    peers.delete(key(principal, host));
    offline(principal, host);
    await connection.close();
    return { ok: true };
  } });

  // Mark the transport boundary before I/O. Only status reads may be repeated.
  function update(ref: Pending, patch?: Partial<RemoteAsk>) {
    const { principal, groupId, postId, askId } = ref;
    if (controller.signal.aborted) return;
    return context.transactions.run(tx => {
      const post = store.groupPost(principal, groupId, postId, tx);
      const ask = post?.remoteAsks?.find(a => a.id === askId);
      if (!post || !ask || !awaiting(ask)) return;
      const roster = store.load(principal, tx);
      const member = roster.remotes?.find(r => r.id === ask.botId);
      const connection = member && peers.get(key(principal, member.host));
      const group = roster.groups.find(g => g.id === groupId);
      const wasPending = ask.status === 'pending';
      const prepared = post.outgoing?.[ask.id];
      if (!member || !connection || member.paused || !roster.enabled || !group?.memberIds.includes(member.id)
        || !sameMembership(group, post, member.id) || !prepared || prepared.binding !== member.binding
        || !group.memberIds.some(id => roster.bots.some(bot => bot.id === id)))
        patch = failed('远程成员已断开或离开群组。若任务已送达，请到对方工作台查看。');
      else if (Date.now() - Date.parse(post.createdAt) > 86400000) patch = failed('结果等待超时，请到对方工作台查看。');
      else if (!patch && wasPending) patch = { status: 'running' };
      else if (!patch && !ask.jobId) patch = failed('上次派发的结果无法确认，请到对方工作台查看。');
      if (patch) {
        Object.assign(ask, patch);
        if (!awaiting(ask) && post.outgoing) delete post.outgoing[ask.id];
        store.revisePost(tx, principal, post);
        if (!awaiting(ask) && roster.pendingRemotes) {
          roster.pendingRemotes = roster.pendingRemotes.filter(item => item.askId !== ask.id);
          store.save(tx, principal, roster);
        }
        context.publishEvents(tx, principal, changed(post.id), events);
      }
      if (awaiting(ask) && member && connection && prepared)
        return { member, connection, ask, wasPending, text: prepared.text };
    });
  }
  async function deliver(ref: Pending) {
    const target = update(ref);
    if (!target) return;
    const { connection, member, ask, text, wasPending } = target;
    try {
      if (wasPending) {
        const { jobId } = await connection.ask(member.targetId, text, ask.id);
        update(ref, { jobId });
      } else {
        const result = await connection.read(ask.jobId!);
        if (result.status !== 'running') update(ref, result);
      }
    } catch {
      update(ref, failed('远程请求结果无法确认，未重新发送。请在对方工作台核对。'));
    }
  }
  context.effect(() => {
    for (const { principal } of store.principals()) offline(principal);
    let cursor = 0;

    function tick() {
      if (controller.signal.aborted || (drained && !peers.size)) return;
      try {
        const pending = store.pendingRemotes();
        drained = !peers.size && !pending.length;
        // Rotate long-running status checks so they cannot starve the next send.
        for (let i = 0; i < pending.length; i++) {
          if (working.size >= 8) break;
          cursor %= pending.length;
          const ref = pending[cursor++]!;
          if (working.has(ref.askId)) continue;
          const task = deliver(ref).catch(() => {}).finally(() => working.delete(ref.askId));
          working.set(ref.askId, task);
        }
      } catch { /* A closed or unavailable store cannot accept a dispatch. */ }
    }
    tick();
    const timer = setInterval(tick, 2000);
    timer.unref();
    return async () => {
      clearInterval(timer);
      controller.abort();
      await Promise.allSettled([...working.values(), ...Array.from(peers.values(), peer => peer.close())]);
      peers.clear();
      claims.clear();
    };
  });
}
