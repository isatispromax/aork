import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import { takeInvite } from './pairing.js';
import styles from './mobile-access.module.css';

interface Devices {
  canManage: boolean;
  addresses: string[];
  lan: string | null;
  https: string | null;
  pinned?: boolean;
  invitation: { id: string; expiresAt: number; approved: boolean } | null;
  pending: { id: string; name: string; code: string; expiresAt: number } | null;
  devices: { id: string; name: string; issuedAt: number; expiresAt: number }[];
}
interface Invitation { id: string; url: string; expiresAt: number }
type Action =
  | { action: 'invite'; origin: string }
  | { action: 'listen'; address: string | null }
  | { action: 'approve' | 'deny' | 'revoke' | 'cancel'; id: string };

function PhoneIcon() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
    <rect x="5.5" y="2" width="13" height="20" rx="3" /><path d="M10 5h4M11 19h2" />
  </svg>;
}

/** Encode locally. No URL, including the invitation secret, is sent to a QR service. */
const InvitationCode = memo(function InvitationCode({ url }: { url: string }) {
  const qr = new QRCode(-1, 0); // auto size, medium error correction
  qr.addData(url);
  qr.make();
  const size = qr.getModuleCount();
  const path = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) if (qr.isDark(row, col)) path.push('M' + col + ' ' + row + 'h1v1h-1z');
  }
  return <svg className={styles.qr} role="img" aria-label="手机配对二维码" width={(size + 8) * 4}
    viewBox={[-4, -4, size + 8, size + 8].join(' ')} shapeRendering="crispEdges">
    <rect x="-4" y="-4" width={size + 8} height={size + 8} fill="white" />
    <path d={path.join('')} fill="black" />
  </svg>;
});

function InvitationView({ invitation, busy, onCancel }: { invitation: Invitation; busy: boolean; onCancel: () => void }) {
  const [copy, setCopy] = useState<'done' | 'manual'>();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const remaining = Math.max(0, Math.ceil((invitation.expiresAt - now) / 1000));
  const destination = new URL(invitation.url);
  const local = new URLSearchParams(destination.hash.slice(1)).has('pin');
  async function copyLink() {
    try { await navigator.clipboard.writeText(invitation.url); setCopy('done'); }
    catch { setCopy('manual'); }
  }
  if (!remaining) return <p role="status">邀请已过期，请重新生成。</p>;
  return <div className={styles.invitation}>
    <InvitationCode url={invitation.url} />
    <div>
      <h3>{local ? '用 Aork 安卓应用扫码' : '用手机扫码'}</h3>
      <p>{destination.host}</p>
      <p>邀请仅可使用一次，{Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')} 后失效。请勿转发给他人。</p>
      <div className={styles.actions}>
        <button onClick={() => void copyLink()}>{copy === 'done' ? '已复制' : '复制配对链接'}</button>
        <button disabled={busy} onClick={onCancel}>取消邀请</button>
      </div>
      {copy === 'manual' && <input readOnly aria-label="请手动复制配对链接" value={invitation.url} onFocus={event => event.currentTarget.select()} />}
    </div>
  </div>;
}

function Connection({ data, busy, send }: { data: Devices; busy: boolean; send: (action: Action) => void }) {
  const [choice, setChoice] = useState('');
  const [address, setAddress] = useState('');
  const useHttps = data.https && (choice ? choice === 'https' : !data.lan);
  const network = data.addresses.includes(address) ? address : data.addresses[0];
  const origin = useHttps ? data.https : data.lan;
  const existing = data.invitation;
  return <>
    <div className={styles.row}>
      <h3>连接方式</h3>
      {data.https && <select aria-label="连接方式" value={useHttps ? 'https' : 'lan'} disabled={busy} onChange={event => setChoice(event.target.value)}>
        <option value="lan">局域网</option><option value="https">{data.pinned ? '工作台 HTTPS' : '可信 HTTPS'}</option>
      </select>}
    </div>
    {useHttps ? data.pinned ? <p>用安卓应用扫码，手机需要能访问 {data.https}。二维码包含这个工作台的证书指纹。</p> : <p>手机浏览器或安卓应用需能访问 {data.https} 并信任其证书。</p> :
      <p>手机与电脑连接同一网络，用 Aork 安卓应用扫码。手机浏览器需使用可信 HTTPS 地址。</p>}
    {!useHttps && !data.lan && (network ? <div className={styles.row}>
      <select aria-label="局域网地址" disabled={busy} value={network} onChange={event => setAddress(event.target.value)}>
        {data.addresses.map(ip => <option key={ip}>{ip}</option>)}
      </select>
      <button className={styles.primary} disabled={busy} onClick={() => send({action:'listen',address:network})}>开启局域网接入</button>
    </div> : <p role="status">暂无可用的局域网地址。请连接 Wi-Fi 或组网 VPN。</p>)}
    {existing && <p>已有待扫描的邀请。重新生成会使之前的链接和二维码失效。</p>}
    <div className={styles.row}>
      {existing ? <button disabled={busy} onClick={() => send({action:'cancel', id:existing.id})}>取消邀请</button> :
        origin && <span>{useHttps && !data.pinned ? '手机浏览器或应用' : '仅安卓应用'}</span>}
      {origin && <button disabled={busy} className={styles.primary} onClick={() => send({action:'invite',origin})}>
        {existing ? '重新生成配对码' : '生成配对码'}
      </button>}
    </div>
  </>;
}

function DevicesDialog({ runtime, close }: { runtime: UiRuntime; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<Devices>();
  const [invitation, setInvitation] = useState<Invitation>();
  const [revoking, setRevoking] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const element = dialog.current!;
    // Removing the dialog from the document also removes it from the top layer.
    // Calling close during a StrictMode cleanup would dismiss the subsequent mount.
    if (!element.open) element.showModal();
  }, []);
  useEffect(() => {
    if (busy) return;
    const stop = runtime.subscribe<Devices>('auth.devices', {
      next(value) {
        setData(value);
        setOffline(false);
        setInvitation(previous => value.canManage && !value.pending && !value.invitation?.approved &&
          previous?.id === value.invitation?.id ? previous : undefined);
      },
      error() { setOffline(true); },
    }, { intervalMs: 1500 });
    return () => { void stop(); };
  }, [busy, runtime]);

  async function send(action: Action) {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const result = await runtime.command<Invitation | {ok: true}>('auth.mobile', action, crypto.randomUUID());
      if ('url' in result) setInvitation(result);
      else if (action.action !== 'revoke') setInvitation(undefined);
      setRevoking(undefined);
      setData(await runtime.query<Devices>('auth.devices', { cache: 'reload' }));
    } catch {
      setError(action.action === 'listen' ? '未能切换局域网接入。请检查所选网卡和宿主状态。' : '未能确认操作结果。请核对设备和邀请状态后重试。');
    } finally { setBusy(false); }
  }
  const pending = data?.pending;
  const approved = data?.invitation?.approved ? data.invitation : null;
  const disabled = busy || offline;
  return <dialog ref={dialog} className={styles.dialog} aria-label="手机接入" onClose={close}>
    <header className={styles.row}>
      <h2><PhoneIcon />手机接入</h2>
      <button className={styles.close} aria-label="关闭手机接入" onClick={() => dialog.current?.close()}>×</button>
    </header>
    <div className={styles.content}>
      {offline && <div role="alert">无法连接宿主，正在重新加载设备…</div>}
      {error && <div role="alert">{error}</div>}
      {!data && !offline && <p role="status">正在读取接入状态…</p>}
      {data && !data.canManage && <p>请在电脑上管理手机接入。</p>}
      {data?.canManage && <>
        <section>
          {pending ? <div className={styles.pending}>
            <h3>确认「{pending.name}」的访问请求</h3>
            <strong aria-label="配对确认码">{pending.code}</strong>
            <p>请核对手机上的确认码。允许后，该设备可在 30 天内操作整个工作台，包括终端、文件和插件。</p>
            <div className={styles.actions}>
              <button disabled={disabled} onClick={() => void send({ action:'deny', id:pending.id })}>拒绝配对</button>
              <button className={styles.primary} disabled={disabled} onClick={() => void send({ action:'approve', id:pending.id })}>允许配对</button>
            </div>
          </div> : approved ? <div className={styles.row}>
            <span role="status">已允许配对，等待手机连接…</span>
            <button disabled={disabled} onClick={() => void send({ action:'cancel', id:approved.id })}>取消邀请</button>
          </div> : invitation ? <InvitationView key={invitation.id} invitation={invitation} busy={disabled} onCancel={() => void send({ action:'cancel', id:invitation.id })} /> :
            <Connection data={data} busy={disabled} send={action => void send(action)} />}
          {data.lan && <div className={styles.listItem}>
            <span>局域网已开启<small>{data.lan}</small></span>
            <button disabled={disabled} onClick={() => void send({action:'listen',address:null})}>关闭局域网接入</button>
          </div>}
        </section>
        <section>
          <h3>已配对设备 · {data.devices.length}</h3>
          {!data.devices.length && <p>尚未配对。安卓应用和浏览器需分别授权。</p>}
          {data.devices.map(device => <div key={device.id} className={styles.listItem}>
            <span>{device.name}<small>{new Date(device.issuedAt).toLocaleString()} 配对</small>
              <small>{new Date(device.expiresAt).toLocaleString()} 到期</small></span>
            {device.id === revoking ? <div className={styles.actions}>
              <button disabled={disabled} onClick={() => setRevoking(undefined)}>取消</button>
              <button className={styles.danger} disabled={disabled} onClick={() => void send({ action:'revoke',id:device.id })}>确认撤销</button>
            </div> : <button disabled={disabled} onClick={() => setRevoking(device.id)}>撤销访问</button>}
          </div>)}
        </section>
      </>}
    </div>
  </dialog>;
}

export function MobileAccess({ runtime }: { runtime: UiRuntime }) {
  const [canManage, setCanManage] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let disposed = false;
    const ignoreInvite = () => { takeInvite(); };
    ignoreInvite();
    window.addEventListener('hashchange', ignoreInvite);
    const check = () => {
      void runtime.query<Devices>('auth.devices', { cache: 'reload' }).then(data => {
        if (!disposed) setCanManage(data.canManage);
      }).catch(() => { /* An alternative authorization provider may not implement pairing. */ });
    };
    check();
    window.addEventListener('online', check);
    return () => {
      disposed = true;
      window.removeEventListener('online', check);
      window.removeEventListener('hashchange', ignoreInvite);
    };
  }, [runtime]);
  if (!canManage) return null;
  return <>
    <button className={styles.open} aria-label="手机接入" title="手机接入" onClick={() => setOpen(true)}><PhoneIcon /><span>手机接入</span></button>
    {open && <DevicesDialog runtime={runtime} close={() => setOpen(false)} />}
  </>;
}
