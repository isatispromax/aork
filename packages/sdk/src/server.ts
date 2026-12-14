import type { AccessState, JsonValue } from './index.js';
import { spawn } from 'node:child_process';

/** The server account's environment as its interactive login shell defines it: where the
 * account's package managers, version managers and Agents put their programs. A Host started
 * from a launcher or a service manager inherits little of it.
 *
 * Form taken from orca's `login-shell-environment.ts` (MIT, Copyright (c) 2026 Lovecast Inc.):
 * the login shell prints its environment NUL-separated between two markers, so banner output
 * before or after never parses as a variable. A shell that fails or hangs resolves to the
 * Host's own environment; an empty capture is never trusted. */
const SHELL_TIMEOUT_MS = 5000;
const SHELL_OUTPUT_LIMIT = 1024 * 1024;
const ENV_START = '__AORK_SHELL_ENV_START__';
const ENV_END = '__AORK_SHELL_ENV_END__';
/** A capture serves later launches for this long; installing an Agent shows after it elapses. */
const CAPTURE_TTL_MS = 30_000;
let captured: { readonly value: Readonly<Record<string, string>>; readonly at: number } | undefined;
let capturing: Promise<Readonly<Record<string, string>>> | undefined;

function hostProcessEnvironment(): Readonly<Record<string, string>> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) environment[name] = value;
  return environment;
}

function parseShellEnvironment(output: Buffer): Readonly<Record<string, string>> | undefined {
  const start = output.indexOf(`\0${ENV_START}\0`);
  const end = start === -1 ? -1 : output.indexOf(`\0${ENV_END}\0`, start + ENV_START.length + 2);
  if (start === -1 || end === -1) return undefined;
  const environment: Record<string, string> = {};
  for (const entry of output.subarray(start + ENV_START.length + 2, end).toString('utf8').split('\0')) {
    const separator = entry.indexOf('=');
    if (separator > 0) environment[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return Object.keys(environment).length > 0 ? environment : undefined;
}

function captureShellEnvironment(): Promise<Readonly<Record<string, string>>> {
  return new Promise(resolve => {
    if (process.platform === 'win32') { resolve(hostProcessEnvironment()); return; }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: Readonly<Record<string, string>>) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    let output: Buffer = Buffer.alloc(0);
    let child: ReturnType<typeof spawn>;
    try { child = spawn(process.env.SHELL || '/bin/sh', ['-ilc', `printf '\\0${ENV_START}\\0'; /usr/bin/env -0; printf '\\0${ENV_END}\\0'`], { stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch { finish(hostProcessEnvironment()); return; }
    // The shell leads its own group, so a start-up file that hangs takes its children with it.
    timer = setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } finish(hostProcessEnvironment()); }, SHELL_TIMEOUT_MS);
    child.stdout?.on('data', (chunk: Buffer) => { if (output.byteLength < SHELL_OUTPUT_LIMIT) output = Buffer.concat([output, chunk]).subarray(0, SHELL_OUTPUT_LIMIT); });
    child.stdout?.on('error', () => finish(hostProcessEnvironment()));
    child.once('error', () => finish(hostProcessEnvironment()));
    child.once('exit', () => finish(parseShellEnvironment(output) ?? hostProcessEnvironment()));
  });
}

/** Resolves the login-shell environment, reusing a capture younger than half a minute. */
export function resolveLoginShellEnvironment(): Promise<Readonly<Record<string, string>>> {
  if (captured && Date.now() - captured.at < CAPTURE_TTL_MS) return Promise.resolve(captured.value);
  capturing ??= captureShellEnvironment().then(value => { captured = { value, at: Date.now() }; return value; }).finally(() => { capturing = undefined; });
  return capturing;
}

/** The named subset of an environment; names the environment lacks are simply absent. */
export function pickEnvironment(environment: Readonly<Record<string, string>>, names: readonly string[]): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of names) if (environment[name] !== undefined) picked[name] = environment[name]!;
  return picked;
}

export type Disposer = () => void | Promise<void>;
/** Available only to the selected authorization provider on the primary listener. */
export interface MobileListener {
  /** Leaf digest for an SSH-deployed HTTPS origin without a public CA. */
  primaryPin?: string;
  addresses(): string[];
  current(): { origin: string; pin: string } | null;
  listen(address: string | null): Promise<void>;
}
export interface RequestContext {
  identity?: string;
  mobileListener?: MobileListener;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  clientAddress: string;
  session: {
    token?: string;
    audience: string;
    issue(token: string, expiresAt: number): void;
  };
}
export interface AuthorizationService {
  inspect(request: RequestContext): AccessState | Promise<AccessState>;
  accessUrl(origin: string): string;
  exchangeToken(request: RequestContext, token: string): void | Promise<void>;
  /** One-time mobile enrollment, before the device has a user session. */
  pair?(request: RequestContext, payload: unknown): unknown;
  verifyCsrf(request: RequestContext): void | Promise<void>;
}
export interface ScopedState {
  get<T extends JsonValue>(key: string): T | undefined;
  set(key: string, value: JsonValue): void;
}
export interface QueryRegistration<T = unknown> {
  access: 'public' | 'authenticated';
  execute(request: RequestContext): T | Promise<T>;
}
/** Synchronous owner-provided database state; external inspection has separate freshness. */
export interface SnapshotRegistration<T = unknown> {
  maxBytes: number;
  read(parameters: Readonly<Record<string, string>>, request: RequestContext, snapshot: ReadSnapshot): T;
}
export interface CommandRegistration<T = unknown> {
  access: 'public' | 'authenticated';
  execute(payload: unknown, request: RequestContext): T | Promise<T>;
}
/** Bounded binary transport; business validation belongs to the owning Plugin. */
export interface ResourceResult { bytes: Uint8Array; mediaType: 'application/json' | 'application/octet-stream'; filename?: string }
export interface ResourceRegistration {
  maxBytes: number;
  read?(parameters: Readonly<Record<string, string>>, request: RequestContext): ResourceResult | Promise<ResourceResult>;
  write?(parameters: Readonly<Record<string, string>>, bytes: Uint8Array, request: RequestContext): ResourceResult | Promise<ResourceResult>;
}
export interface ServerPluginContext {
  readonly pluginId: string;
  readonly owner: OwnerDescriptor;
  verifyOwner(value: OwnerDescriptor): OwnerDescriptor;
  requireCapability(capability: string): void;
  readonly config: Readonly<Record<string, JsonValue>>;
  readonly state: ScopedState;
  readonly repository: OwnerRepository;
  readonly transactions: BackgroundTransactions;
  factStream<T>(name: string, schema: RuntimeSchema<T>): FactStream<T>;
  consumeFacts<T>(source: FactSource<T>, consumer: FactConsumer<T>): Disposer;
  readonly directories: Readonly<{ managedWorkspaces: string; pluginState: string }>;
  provide<T>(serviceId: string, value: T): void;
  /** Host binds each returned facade to the actual consuming Plugin scope. Never expose its authority. */
  provideScoped<T>(serviceId: string, bind: (consumer: OwnerDescriptor) => T): void;
  service<T>(serviceId: string): T;
  resource(name: string, registration: ResourceRegistration): void;
  query<T>(name: string, query: QueryRegistration<T>): void;
  snapshot<T>(name: string, registration: SnapshotRegistration<T>): void;
  publishEvents(transaction: SyncTransaction, principal: string, events: readonly BrowserEventDraft[], contracts: Readonly<Record<string, { version: number; payload: RuntimeSchema<unknown> }>>): void;
  command<T>(name: string, command: CommandRegistration<T>): void;
  durableCommand<P, F, R>(name: string, command: DurableCommandRegistration<P, F, R>): void;
  effect(setup: () => Disposer): void;
  /** Runtime authorities report actual managed work; never infer idleness from timeouts. */
  lifecycleGuard(authority: LifecycleAuthority): void;
}
export interface ServerPlugin { persistence?: RepositoryDeclaration; activate(context: ServerPluginContext): void | Disposer | Promise<void | Disposer> }
export const AUTHORIZATION_SERVICE = 'aork.authorization@1';

/** Explicit local entry loaded under the same exclusive data lock, without server activation. */
export interface LocalMaintenancePlugin {
  maintain(context: Readonly<{ pluginId: string; state: ScopedState }>, action: string): JsonValue | Promise<JsonValue>;
}

/** Read-only Host mechanism; normal diagnostics presentation and HTTP query belong to a plugin. */
export const HOST_CAPABILITIES: readonly string[] = ['diagnostics.read', 'plugins.manage', 'filesystem.read', 'filesystem.write', 'process.spawn'];
export const PLUGIN_DIAGNOSTICS_SERVICE = 'aork.plugins.diagnostics@1';
export interface PluginDiagnosticsSnapshot {
  profile: import('./index.js').DistributionProfile;
  pluginGraphHash: string;
  plugins: Array<{ id: string; version: string; requires: string[]; provides: string[]; capabilities: string[]; configured: boolean }>;
  diagnostics: import('./index.js').Diagnostic[];
  rejected?: import('./index.js').Diagnostic;
}
export interface PluginDiagnosticsService { inspect(): Promise<PluginDiagnosticsSnapshot> }
/** Only the owning storage adapter can create a live synchronous transaction. */
declare const transactionBrand: unique symbol;
export interface SyncTransaction { readonly [transactionBrand]: true }
declare const readSnapshotBrand: unique symbol;
/** Distinct from write transactions; expires when its synchronous participant returns. */
export interface ReadSnapshot { readonly [readSnapshotBrand]: true }
export type SqlValue = string | number | bigint | null | Uint8Array;
export interface RepositoryDeclaration {
  /** Use repositoryNamespace(pluginId); declarations may reference only this owner. */
  namespace: string;
  migrations: readonly { version: number; statements: readonly string[] }[];
  statements: Readonly<Record<string, { sql: string; mode: 'read' | 'write' }>>;
}
export interface OwnerRepository {
  all<Row>(name: string, values?: readonly SqlValue[], transaction?: SyncTransaction | ReadSnapshot): Row[];
  run(transaction: SyncTransaction, name: string, values?: readonly SqlValue[]): { changes: number };
}
export interface RuntimeSchema<T> { parse(value: unknown): T }
export interface BrowserEventDraft { type: string; version: number; entityId: string; payload: unknown }
export interface DurableCommandRegistration<Payload = unknown, Prepared = unknown, Result = unknown> {
  version: number;
  payload: RuntimeSchema<Payload>;
  result: RuntimeSchema<Result>;
  events: Readonly<Record<string, { version: number; payload: RuntimeSchema<unknown> }>>;
  /** Filesystem / other external I/O belongs here, before the synchronous transaction. */
  /** Admission surrounds preparation and the actual short commit, including duplicate handling. */
  admit?<T>(payload: Payload, request: RequestContext, commit: () => Promise<T>): Promise<T>;
  prepare?(payload: Payload, request: RequestContext): Prepared | Promise<Prepared>;
  execute(payload: Payload, prepared: Prepared, transaction: SyncTransaction, request: RequestContext): { result: Result; events: readonly BrowserEventDraft[] };
}

/** Injective, prefix-free identifier: `_` escapes IDs and `__` terminates the owner. */
export function repositoryNamespace(pluginId: string): string {
  if (!/^[a-z][a-z0-9.-]*$/.test(pluginId)) throw new TypeError('Invalid Plugin ID');
  return `plugin_${pluginId.replaceAll('.', '_d').replaceAll('-', '_h')}__`;
}

/** Reserved Host mechanism. Presentation remains replaceable Plugin UI. */
export const PLUGIN_MANAGEMENT_SERVICE = 'aork.plugins.management@1';
export interface LifecycleAuthority {
  /** Hold the runtime admission barrier until release, including rollback. No heartbeat or expiry implies idle. */
  acquireChange(affectedPluginIds: readonly string[]): { state: 'idle' | 'busy' | 'unknown'; release: Disposer } | Promise<{ state: 'idle' | 'busy' | 'unknown'; release: Disposer }>;
}
export interface PluginManagementSnapshot {
  pluginGraphHash: string;
  profile: import('./index.js').DistributionProfile;
  plugins: Array<{ id: string; version: string; enabled: boolean; selected: boolean; status: 'active' | 'disabled' | 'available'; capabilities: string[]; requires: string[]; provides: string[]; dependencies: import('./index.js').PluginManifest['dependencies']; config: Record<string, import('./index.js').JsonValue>; configSchema?: import('./index.js').PluginManifest['configSchema']; ui: import('./index.js').PluginManifest['ui'] }>;
}
export interface PluginManagementService {
  inspect(): Promise<PluginManagementSnapshot>;
  configure(pluginId: string, config: Record<string, import('./index.js').JsonValue>, version?:string): Promise<{pluginGraphHash: string; reloadRequired: true}>;
  setEnabled(pluginId: string, enabled: boolean, version?:string): Promise<{pluginGraphHash: string; reloadRequired: true}>;
  compose(ui: import('./index.js').DistributionProfile['ui']): Promise<{pluginGraphHash: string; reloadRequired: true}>;
}

/** Immutable Host-issued activation identity; verification rejects forged descriptors. */
export interface OwnerDescriptor { readonly pluginId: string; readonly version: string; readonly hostEpoch: string; readonly pluginGraphHash: string; readonly grants: readonly string[]; readonly serviceOwners: Readonly<Record<string, Readonly<{ pluginId: string; version: string }>>> }

/** Autonomous work uses the same single connection and expiring synchronous token as commands. */
export interface BackgroundTransactions { run<T>(execute: (transaction: SyncTransaction) => T): T }
declare const factSourceBrand: unique symbol;
export interface FactSource<T> { readonly [factSourceBrand]: T }
export interface FactStream<T> { readonly source:FactSource<T>; append(transaction: SyncTransaction, entityId: string, payload: T): void }
export interface FactConsumer<T> {
  id: string;
  events: Readonly<Record<string, { version: number; payload: RuntimeSchema<unknown> }>>;
  apply(fact: Readonly<{ entityId: string; payload: T }>, transaction: SyncTransaction): { principal: string; events: readonly BrowserEventDraft[] };
}
