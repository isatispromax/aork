import { useEffect, useLayoutEffect, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import styles from './login.module.css';

const token = /^[a-zA-Z0-9_-]{43}$/;

/** Invitations travel in a fragment, never a request URL. Consume even a malformed
 * fragment so a later copy, reload or sign-out does not replay a capability. */
export function takeInvite(): string | undefined {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('pair')) return;
  history.replaceState(history.state, '', location.pathname + location.search);
  const pairs = params.getAll('pair');
  const pins = params.getAll('pin');
  if (!isSecureContext || pairs.length !== 1 || !token.test(pairs[0]!) ||
    pins.length > 1 || (pins.length && !token.test(pins[0]!)) ||
    [...params.keys()].some(key => key !== 'pair' && key !== 'pin')) return '';
  return pairs[0];
}

export function usePairingInvite() {
  const [invite, setInvite] = useState<string>();
  useLayoutEffect(() => {
    const receive = () => {
      const next = takeInvite();
      if (next !== undefined) setInvite(next);
    };
    receive();
    window.addEventListener('hashchange', receive);
    return () => window.removeEventListener('hashchange', receive);
  }, []);
  return invite;
}

function deviceName() {
  const ua = navigator.userAgent;
  if (ua.includes('AorkAndroid/')) return 'Aork 安卓应用';
  const browser = ua.includes('Edg') ? 'Edge' : ua.includes('Firefox/') ? 'Firefox' : ua.includes('Chrome/') ? 'Chrome' : '浏览器';
  return /Android/.test(ua) ? 'Android · ' + browser : browser;
}

interface Claim { id: string; secret: string; code: string }
class PairingRejected extends Error {}

async function post<T>(body: object, signal: AbortSignal): Promise<T> {
  const response = await fetch('/api/pairing', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  if (!response.ok) {
    if (response.status === 429) throw new PairingRejected('尝试次数过多。请稍后在电脑上重新生成邀请。');
    if (response.status < 500) throw new PairingRejected('邀请已失效、已被使用或配对被拒绝。请在电脑上重新生成邀请。');
    throw new Error('PAIRING_UNAVAILABLE');
  }
  return response.json();
}

export function Pairing({ runtime, invite }: { runtime: UiRuntime; invite: string }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState(invite ? '' : '邀请格式无效。请重新扫描电脑上的二维码。');
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => {
    if (!invite) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const until = Date.now() + 300_000;

    async function poll(claim: Claim) {
      if (signal.aborted) return;
      if (Date.now() >= until) {
        setError('邀请已过期。请在电脑上重新生成邀请。');
        return;
      }
      try {
        const { state } = await post<{state: 'pending' | 'authorized'}>({ action: 'poll', id: claim.id, secret: claim.secret }, signal);
        if (signal.aborted) return;
        if (state === 'authorized') {
          // A successful poll sets the HttpOnly cookie. Never persist the claim secret.
          const access = await runtime.refreshAccess();
          if (access.state !== 'authenticated' && !signal.aborted) setError('未能保存授权。请允许 Cookie 后重新打开工作台。');
          return;
        }
        setReconnecting(false);
        timer = window.setTimeout(() => void poll(claim), 1200);
      } catch (reason) {
        if (signal.aborted) return;
        if (reason instanceof PairingRejected) {
          setError(reason.message);
          return;
        }
        setReconnecting(true);
        // A lost response may have already installed the cookie. Probe before polling again.
        const access = await runtime.refreshAccess().catch(() => undefined);
        if (!signal.aborted && access?.state !== 'authenticated') timer = window.setTimeout(() => void poll(claim), 3000);
      }
    }

    // Let React finish its mount/cleanup pass before spending a single-use invitation.
    queueMicrotask(() => {
      if (signal.aborted) return;
      void post<Claim>({ action: 'claim', invite, name: deviceName() }, signal).then(claim => {
        if (signal.aborted) return;
        setCode(claim.code);
        void poll(claim);
      }, reason => {
        if (!signal.aborted) setError(reason instanceof PairingRejected ? reason.message : '无法连接宿主。请检查网络后重新扫码。');
      });
    });
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [invite, runtime]);

  return <section className={styles.card} aria-labelledby="access-title">
    <span className={styles.eyebrow}>手机接入</span>
    <h1 id="access-title">{error ? '无法配对' : code ? '请在电脑上确认' : '正在连接宿主…'}</h1>
    {error ? <p className={styles.error} role="alert">{error}</p> : code && <>
      <p className={styles.description}>请核对两端的确认码。只有确认码一致时，才在电脑上点「允许配对」。</p>
      <div className={styles.notice} role="status">
        <strong className={styles.confirmation} aria-label="配对确认码">{code}</strong>
        <p>{reconnecting ? '连接中断，正在重连…' : '等待电脑确认，授权后自动进入工作台。'}</p>
      </div>
    </>}
    <button className={styles.login} onClick={() => location.reload()}>{error ? '返回登录页' : '离开配对页面'}</button>
  </section>;
}
