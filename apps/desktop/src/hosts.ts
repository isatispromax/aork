/** 外壳记住的宿主：本机宿主与用户自己填的远程宿主。
 *
 * 「连哪个宿主」是外壳自己的关注点，不是工作台的业务界面，因此这份清单由外壳保管：它只记
 * 地址与名字，不记任何凭据。 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 外壳记住的一个宿主。 */
export interface HostEntry {
  /** 宿主的来源地址：协议、主机与端口。 */
  origin: string;
  /** 外壳给它起的名字。 */
  label: string;
  /** 它是外壳自己拉起的本机宿主，还是用户填的远程宿主。 */
  kind: 'local' | 'remote';
}

/** 外壳记住的全部状态：用户填过的远程宿主，以及窗口当前面对的那个。 */
export interface HostState {
  /** 窗口当前面对的宿主来源地址；重启后外壳回到它。 */
  selected?: string;
  /** 用户填过的远程宿主。 */
  hosts: HostEntry[];
}

/** 还没记住任何宿主时的状态。 */
export const emptyHostState: HostState = { hosts: [] };

/** 把用户填的地址变成宿主的来源地址。
 *
 * 用户填的可能是 `aork.example.com`，也可能是完整的 `https://aork.example.com`。没有协议的
 * 地址按 https 处理：远程宿主走系统信任链，明文只在本机开发时用。地址里不许带路径、参数或
 * 凭据——宿主的工作台就在它的根路径上。 */
export function normalizeOrigin(address: string): string {
  const text = address.trim();
  if (!text) throw new Error('Please enter the remote Host address.');
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try { url = new URL(candidate); } catch { throw new Error(`The remote Host address cannot be read: ${address}`); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`The remote Host address must be http or https: ${address}`);
  if (url.username || url.password) throw new Error('The remote Host address must not carry a user name or a password.');
  if (url.pathname !== '' && url.pathname !== '/') throw new Error(`The remote Host address is an origin, not a path: ${address}`);
  if (url.search || url.hash) throw new Error(`The remote Host address is an origin, not a query: ${address}`);
  return url.origin;
}

/** 外壳给宿主起的名字：来源地址里的主机名。 */
export function hostLabel(origin: string): string {
  try { return new URL(origin).host; } catch { return origin; }
}

/** 外壳自己的宿主清单。 */
export interface HostStore {
  /** 记住的状态；清单读不出来就是空的。 */
  read(): HostState;
  /** 记住新的状态。 */
  write(state: HostState): void;
}

/** 外壳的宿主清单文件：一份 JSON，只有地址与名字，没有凭据。 */
export function createHostStore(file: string): HostStore {
  return {
    read() {
      let parsed: unknown;
      try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { return { ...emptyHostState }; }
      return hostStateOf(parsed) ?? { ...emptyHostState };
    },
    write(state) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`);
    },
  };
}

/** 清单文件的内容：读得懂就是清单，读不懂就是空清单——一份坏文件不该带走整个应用。 */
function hostStateOf(value: unknown): HostState | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { selected?: unknown; hosts?: unknown };
  const hosts: HostEntry[] = [];
  if (Array.isArray(record.hosts)) {
    for (const entry of record.hosts) {
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as { origin?: unknown; label?: unknown; kind?: unknown };
      if (typeof candidate.origin !== 'string') continue;
      let origin: string;
      try { origin = normalizeOrigin(candidate.origin); } catch { continue; }
      hosts.push({
        origin,
        label: typeof candidate.label === 'string' && candidate.label ? candidate.label : hostLabel(origin),
        kind: candidate.kind === 'local' ? 'local' : 'remote',
      });
    }
  }
  const selected = typeof record.selected === 'string' && record.selected ? record.selected : undefined;
  return { ...(selected ? { selected } : {}), hosts };
}
