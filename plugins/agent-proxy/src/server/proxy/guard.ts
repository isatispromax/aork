/**
 * 安全守卫（浏览器/DNS-rebinding 防护），移植自 cc-switch browser_guard.rs。
 *
 * 出处：/home/isatis/gh/cc-switch/src-tauri/src/proxy/browser_guard.rs:74-149
 * - 代理会原位替换请求凭据，任何能连到端口的东西都能消耗用户凭据；CLI 客户端
 *   从不发 Origin，而浏览器对每个 POST（含 no-cors）与 WebSocket 握手都带
 *   Origin——拒绝带 Origin 的请求即可阻止网页跨站调用代理（403）。
 * - 回环监听（或同宿主对端打向通配监听）时额外校验 Host：DNS-rebinding 页面
 *   必须用它自己的域名到达本代理，因此只接受公网 DNS 无法指向的本机名字
 *   （IP 字面量 / localhost / .localhost / .local / .internal）。
 * - 只读头部，请求本身原样放行（顺序信息由 forwarder 从 rawHeaders 重建）。
 *
 * 本文件保持纯逻辑（零 node: 导入），server.ts 负责把 socket 地址与头部喂进来。
 */

/** cc-switch browser_guard.rs:74-93 check_request 的逐条移植。 */
export interface GuardRequest {
  path: string;
  originHeader?: string | undefined;
  hostHeader?: string | undefined;
  /** 引擎实际绑定的监听地址（热更新只换配置不改监听，取实测值）。 */
  listenAddress: string;
  /** 本次 TCP 连接的对端地址（req.socket.remoteAddress）。 */
  remoteAddress?: string | undefined;
  /** 本次 TCP 连接的本端地址（req.socket.localAddress）。 */
  localAddress?: string | undefined;
}

export type GuardVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** 监听地址是否在回环上（含 IPv4-mapped IPv6，见 browser_guard.rs:114-121）。 */
export function isLoopbackListenAddress(listenAddress: string): boolean {
  const address = listenAddress.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (address.toLowerCase() === 'localhost') return true;
  return isLoopbackIp(address);
}

function isLoopbackIp(value: string): boolean {
  // IPv4：127.0.0.0/8。IPv6：::1 或 ::ffff:127.0.0.1（canonical 后回环）。
  if (value.includes(':')) {
    const unmapped = value.toLowerCase().replace(/^::ffff:/, '');
    return unmapped === '::1' || unmapped === '127.0.0.1';
  }
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  return parts.every(part => /^\d+$/.test(part) && Number(part) <= 255) && Number(parts[0]) === 127;
}

/** Host 头里的主机名：小写、去端口/方括号/结尾点（browser_guard.rs:124-131）。 */
export function hostNameOfHostHeader(value: string): string | null {
  let host = value.trim();
  if (!host) return null;
  // Authority 形式 [v6]:port 或 host:port。
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end === -1) return null;
    host = host.slice(1, end);
  } else if ((host.match(/:/g)?.length ?? 0) === 1) {
    host = host.slice(0, host.indexOf(':'));
  }
  host = host.replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '').toLowerCase();
  return host === '' ? null : host;
}

/** rebinding 页面用不了的名字（browser_guard.rs:136-149）。 */
export function isLocalHostHeader(host: string): boolean {
  if (isLoopbackIp(host) || isAnyIpLiteral(host)) return true;
  if (host === 'localhost') return true;
  return ['.localhost', '.local', '.internal'].some(suffix => host.endsWith(suffix));
}

function isAnyIpLiteral(host: string): boolean {
  if (host.includes(':')) return true; // IPv6 字面量
  const parts = host.split('.');
  return parts.length === 4 && parts.every(part => /^\d+$/.test(part) && Number(part) <= 255);
}

/** 同宿主对端：回环来源，或 remote == local（通配监听被本机接口访问）。 */
export function isSameHostPeer(remoteAddress: string | undefined, localAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const remote = remoteAddress.replace(/^::ffff:/, '');
  if (isLoopbackIp(remote) || remote === '::1') return true;
  if (!localAddress) return false;
  return remote === localAddress.replace(/^::ffff:/, '');
}

export function checkBrowserGuard(request: GuardRequest): GuardVerdict {
  // Origin 出现即拒绝（aork 没有带令牌的命名空间，无需 cc-switch 的 /claude-desktop/ 豁免）。
  if (typeof request.originHeader === 'string' && request.originHeader.trim() !== '') {
    return { ok: false, reason: '拒绝网页发起的请求：本地代理只接受本机 CLI 客户端' };
  }
  if (isLoopbackListenAddress(request.listenAddress) || isSameHostPeer(request.remoteAddress, request.localAddress)) {
    if (typeof request.hostHeader === 'string' && request.hostHeader.trim() !== '') {
      const host = hostNameOfHostHeader(request.hostHeader);
      if (!host || !isLocalHostHeader(host)) {
        return { ok: false, reason: 'Host 头不是本机地址：疑似 DNS 重绑定，已拦截' };
      }
    }
  }
  return { ok: true };
}
