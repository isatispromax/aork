import { useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { command } from './data.js';
import { useAction } from './panel-parts.js';
import type { RemoteMember } from './remote-types.js';
import css from './setup.module.css';

type Target = Pick<RemoteMember, 'id' | 'name' | 'paused'>;
type Pairing = { code: string; host: string; expiresAt: number };

export function RemoteSettings({ runtime, members }: { runtime: UiRuntime; members: RemoteMember[] }) {
  const action = useAction();
  const [open, setOpen] = useState(false);
  const [hosts, setHosts] = useState<string[]>([]);
  const [pairing, setPairing] = useState<Pairing>();
  const [source, setSource] = useState<{ host: string; bots: Target[] }>();
  const [targetId, select] = useState('');
  const [name, rename] = useState('');
  const [message, show] = useState('');
  const [removing, remove] = useState('');
  // Pairing secrets must never enter durable commands or browser storage.
  const call = <T,>(method: string, input: unknown) => runtime.command<T>('bots.' + method, input, crypto.randomUUID());
  async function refresh() {
    const { hosts } = await runtime.query<{ hosts: string[] }>('bots.connectedPeers', { cache: 'reload' });
    setHosts(hosts);
  }
  function choose(host: string, bot?: Target) {
    select(bot?.id ?? '');
    rename(members.find(m => m.host === host && m.targetId === bot?.id)?.name ?? bot?.name ?? '');
  }
  async function load(host: string) {
    setSource(undefined);
    show('');
    const { bots } = await call<{ bots: Target[] }>('remoteList', { host });
    setSource({ host, bots });
    choose(host, bots.find(bot => !bot.paused));
  }
  async function confirm() {
    if (!pairing || pairing.expiresAt <= Date.now()) {
      setPairing(undefined);
      throw new Error('配对已过期，请重新生成链接。');
    }
    const result = await call<{ pending: boolean; host?: string }>('confirmRemote', { code: pairing.code });
    if (!result.host) return show('还在等待对方确认，请允许配对后再继续。');
    setPairing(undefined);
    await refresh();
    await load(result.host);
  }
  return <section className={css.card + ' ' + css.remote}>
    <div><span><strong>跨工作台群聊</strong>
      <small>加入其他 Aork 工作台的 Bot。在消息开头 @ 对方，确认接收方、问题和可选的公开对话摘录后再发送。附件不会外发。</small>
    </span>
      <button type="button" aria-expanded={open} disabled={action.busy} onClick={() => {
        if (!open) void action.run(refresh);
        setOpen(!open);
      }}>{open ? '收起' : '管理'}</button>
    </div>
    {open && <>
      {members.map(m => <div key={m.id}>
        <span><strong>@{m.name}</strong> · {m.paused ? '未连接' : '已添加'}<small>{m.host}</small></span>
        {removing === m.id ? <>
          <button type="button" onClick={() => remove('')}>取消</button>
          <button type="button" disabled={action.busy} onClick={() => void action.run(async () => {
            await command(runtime, 'bots.removeRemote', { id: m.id });
            remove('');
          })}>从所有群移除</button>
        </> : <button type="button" onClick={() => remove(m.id)}>移除</button>}
      </div>)}
      {hosts.map(host => <div key={host}>
        <span>{host}</span>
        <button type="button" disabled={action.busy} onClick={() => void action.run(() => load(host))}>选择 Bot</button>
        <button type="button" disabled={action.busy} onClick={() => void action.run(async () => {
          if (source?.host === host) setSource(undefined);
          show('');
          try { await call('disconnectRemote', { host }); }
          finally { await refresh(); }
        })}>断开</button>
      </div>)}
      {source && <div>
        <span><strong>{source.host}</strong>
          {source.bots.some(bot => !bot.paused) ? <>
            <select aria-label="远程 Bot" value={targetId} onChange={event => choose(source.host, source.bots.find(b => b.id === event.target.value))}>
              {source.bots.map(bot => <option key={bot.id} value={bot.id} disabled={bot.paused}>{bot.name}{bot.paused ? '（已暂停）' : ''}</option>)}
            </select>
            <input maxLength={60} value={name} onChange={event => rename(event.target.value)} aria-label="远程 Bot 群聊名称" placeholder="群聊名称" />
          </> : <small>该工作台没有可用的 Bot。</small>}
        </span>
        {targetId && <button type="button" disabled={action.busy || !name.trim()} onClick={() => void action.run(async () => {
          await command(runtime, 'bots.addRemote', { host: source.host, targetId, name });
          show('已保存 @' + name.trim() + '，可在新建或编辑群组时选择。');
          setSource(undefined);
        })}>保存成员</button>}
      </div>}
      <div>
        <span>
          <strong>只配对自己信任的工作台</strong>
          <small>配对将授予此工作台设备级访问权，包括对方的终端、文件和插件。可在对方的「手机接入」撤销授权。凭证仅保存在本机服务内存中，重启后需重新配对并保存成员。</small>
          {pairing ? <>
            <p>请在 {pairing.host} 核对确认码 <b>{pairing.code}</b> 并允许配对。</p>
            <button type="button" disabled={action.busy} onClick={() => void action.run(confirm)}>对方已确认，继续</button>
            <button type="button" disabled={action.busy} onClick={() => { setPairing(undefined); show(''); }}>换一个链接</button>
          </> : <form onSubmit={event => {
            event.preventDefault();
            const field = event.currentTarget.elements.namedItem('invite') as HTMLInputElement;
            const link = field.value.trim();
            field.value = '';
            show('');
            void action.run(async () => setPairing(await call<Pairing>('pairRemote', { link })));
          }}>
            <small>在对方「手机接入」中生成配对码，复制 HTTPS 配对链接。</small>
            <input type="password" aria-label="配对链接" name="invite" maxLength={640} required autoComplete="off" placeholder="粘贴配对链接" />
            <button disabled={action.busy} type="submit">请求配对</button>
          </form>}
          {message && <small role="status">{message}</small>}
          {action.error && <p role="alert" className={css.error}>{action.error}</p>}
        </span>
      </div>
    </>}
  </section>;
}
