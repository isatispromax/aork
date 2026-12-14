/** The Hosts the shell remembers: the Local Host and the Remote Hosts the user entered.
 *
 * Which Host to talk to is the shell's own concern, not a business screen of the workbench, so
 * the shell keeps names, addresses, public TLS leaves and system SSH targets, never a credential. */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { deploymentCertificate, type HostAddress } from './host-source.js';
import { systemSshTarget, type SystemSshTarget } from './ssh-deploy.js';

/** One Host the shell remembers. */
export interface HostEntry extends HostAddress {
  /** The name the shell gave it. */
  label: string;
  /** Whether it is the Local Host the shell started itself or a Remote Host the user entered. */
  kind: 'local' | 'remote';
  systemSsh?: SystemSshTarget;
}

/** Everything the shell remembers: the Remote Hosts the user entered and the one the window is
 * facing now. */
export interface HostState {
  /** The origin address of the Host the window is facing; the shell returns to it after a
   * restart. */
  selected?: string;
  /** The Remote Hosts the user entered. */
  hosts: HostEntry[];
}

/** The state before any Host is remembered. */
export const emptyHostState: HostState = { hosts: [] };

/** Turns the address the user entered into the Host's origin address.
 *
 * The user may type `aork.example.com` or the full `https://aork.example.com`. An address without
 * a protocol is taken as https: a Remote Host goes through the system's chain of trust, and
 * plaintext is only for development on the machine itself. The address may not carry a path, a
 * query or a credential — the Host's workbench sits on its root path. */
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

/** The name the shell gives a Host: the host name in its origin address. */
export function hostLabel(origin: string): string {
  try { return new URL(origin).host; } catch { return origin; }
}

/** The shell's own list of Hosts. */
export interface HostStore {
  /** The remembered state; a list that cannot be read is empty. */
  read(): HostState;
  /** Remembers a new state. */
  write(state: HostState): void;
}

/** The shell's Host list file: one JSON document with addresses and names, without credentials. */
export function createHostStore(file: string): HostStore {
  return {
    read() {
      let parsed: unknown;
      try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { return { ...emptyHostState }; }
      return hostStateOf(parsed) ?? { ...emptyHostState };
    },
    write(state) {
      mkdirSync(dirname(file), { recursive: true });
      const hosts = state.hosts.map(({ systemSsh, ...entry }) => ({
        ...entry, systemSsh: entry.certificate ? systemSshTarget(systemSsh) : undefined,
      }));
      writeFileSync(file, `${JSON.stringify({ version: 1, ...state, hosts }, null, 2)}\n`);
    },
  };
}

/** The content of the list file: what can be read is the list, what cannot is an empty list — a
 * bad file must not take the whole application down. */
function hostStateOf(value: unknown): HostState | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { selected?: unknown; hosts?: unknown };
  const hosts: HostEntry[] = [];
  if (Array.isArray(record.hosts)) {
    for (const entry of record.hosts) {
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as { origin?: unknown; label?: unknown; kind?: unknown; certificate?: unknown; systemSsh?: unknown };
      if (typeof candidate.origin !== 'string') continue;
      let origin: string;
      try { origin = normalizeOrigin(candidate.origin); } catch { continue; }
      let certificate: string | undefined;
      if (candidate.certificate !== undefined) {
        if (typeof candidate.certificate !== 'string' || candidate.kind !== 'remote') continue;
        try { certificate = deploymentCertificate(origin, candidate.certificate).toString(); } catch { continue; }
      }
      const systemSsh = certificate && systemSshTarget(candidate.systemSsh);
      hosts.push({
        origin,
        ...(systemSsh && { systemSsh }),
        ...(certificate && { certificate }),
        label: typeof candidate.label === 'string' && candidate.label ? candidate.label : hostLabel(origin),
        kind: candidate.kind === 'local' ? 'local' : 'remote',
      });
    }
  }
  const selected = typeof record.selected === 'string' && record.selected ? record.selected : undefined;
  return { ...(selected ? { selected } : {}), hosts };
}
