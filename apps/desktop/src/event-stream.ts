import WebSocket from 'ws';
import { deploymentAgent, fetchHost, type HostSource } from './host-source.js';
import type { ShellLog } from './log.js';
import type { DurableEventLike } from './notification.js';

/** The Host's public event stream, read from the shell's own process. The shell is not a
 * browser: it can set the request headers the Host's upgrade demands, so it subscribes to the
 * same stream the workbench reads, with the same public contract and no Host-side change. */

/** The frames the Host's event stream sends. These are the shapes of the public event-stream
 * contract; the shell reads them without a copy of the SDK's runtime. */
export type EventStreamFrame =
  | { kind: 'ready'; streamId: string; cursor: string }
  | { kind: 'events'; events: DurableEvent[]; cursor: string }
  | { kind: 'resync'; reason: string }
  | { kind: 'access'; state: 'unauthenticated' | 'unavailable' }
  | { kind: 'reload' };

/** One durable event, as the Host publishes it. */
export interface DurableEvent {
  readonly id: string;
  readonly seq: string;
  readonly owner: string;
  readonly type: string;
  readonly version: number;
  readonly entityId: string;
  readonly payload: unknown;
}

/** Where the shell reads the stream from. */
export type EventStreamSource = HostSource;

export interface EventStreamOptions extends HostSource {
  /** The public snapshot the legal cursor comes from. */
  snapshot: string;
  /** The shell's own log. */
  log: ShellLog;
  /** A durable event the shell has to look at. */
  onEvent(event: DurableEventLike): void;
  /** A snapshot requires the active graph hash, refreshed on reconnect. */
  onGraph?(hash: string, pluginIds: string[]): void;
  /** The session is gone: the shell stops announcing and stops listening. */
  onAccess?(state: 'unauthenticated' | 'unavailable'): void;
  /** The plugin graph changed: the shell starts over with the new graph. */
  onReload?(): void;
  /** The shell is subscribed: the cursor is legal and the stream is live. */
  onSubscribed?(cursor: string, streamId: string): void;
  /** The stream must resynchronize; a new snapshot is on its way. */
  onResync?(reason: string): void;
}

export interface EventStreamClient {
  /** Starts the subscription. */
  start(): void;
  /** Stops it: the socket is closed and no further subscription is made. */
  stop(): void;
  /** Whether the shell is subscribed right now. */
  readonly subscribed: boolean;
}

/** How long the shell waits before it subscribes again after a lost connection. */
const RECONNECT_MIN_MS = 250;
/** The longest the shell waits between two attempts. */
const RECONNECT_MAX_MS = 5_000;
/** How long the shell waits for the Host's answer to its own question. */
const REQUEST_TIMEOUT_MS = 10_000;
/** The largest frame the shell accepts from the Host. */
const MAX_FRAME_BYTES = 300 * 1024;

/** A cursor is a bounded decimal number: the Host compares them as BigInts. */
const decimal = (value: unknown): value is string =>
  typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value);

/** The shell's own subscription to the Host's public event stream.
 *
 * The cursor comes from a snapshot: the Host keeps only a bounded number of events, so a cursor
 * that is too old is answered with a resync instead of the events the shell missed. Every
 * resync takes a fresh snapshot and subscribes again; the connection is one of the identity's
 * connections and there is only ever one of them. */
export function createEventStreamClient(options: EventStreamOptions): EventStreamClient {
  let stopped = false;
  let socket: WebSocket | undefined;
  let subscribed = false;
  let backoff = RECONNECT_MIN_MS;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The starting snapshot and the latest fully handled page on that stream. */
  let snapshot: { cursor: string; streamId: string } | undefined;

  const closeSocket = () => {
    const current = socket;
    socket = undefined;
    subscribed = false;
    if (!current) return;
    current.removeAllListeners();
    // The connection is released at once: the shell never holds two of them.
    try { current.terminate(); } catch { /* the socket is already gone */ }
  };

  const schedule = () => {
    if (stopped || timer) return;
    const wait = backoff;
    backoff = Math.min(RECONNECT_MAX_MS, backoff * 2);
    timer = setTimeout(() => { timer = undefined; void subscribe(); }, wait);
    // The retry must not hold the application open on its own.
    timer.unref?.();
  };

  /** The Host's own plugin graph: the event stream's `graph` parameter is this hash, and the
   * snapshot the cursor comes from has to be read under it. */
  const readGraph = async (): Promise<string> => {
    const response = await fetchHost(options, '/api/bootstrap', {
      headers: { Cookie: options.cookie },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The Host answered its bootstrap with ${response.status}.`);
    const value = await response.json() as { pluginGraphHash?: unknown; plugins?: { id: string }[] };
    if (typeof value.pluginGraphHash !== 'string') throw new Error('The Host reported no plugin graph.');
    options.onGraph?.(value.pluginGraphHash, Array.isArray(value.plugins) ? value.plugins.map(plugin => plugin.id) : []);
    return value.pluginGraphHash;
  };

  const readSnapshot = async (graph: string): Promise<{ cursor: string; streamId: string }> => {
    const response = await fetchHost(options, `/api/snapshots/${options.snapshot}`, {
      headers: { Cookie: options.cookie, 'X-Aork-Graph': graph },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The Host answered its ${options.snapshot} snapshot with ${response.status}.`);
    const value = await response.json() as { cursor?: unknown; streamId?: unknown };
    if (!decimal(value.cursor) || typeof value.streamId !== 'string') {
      throw new Error('The Host reported no snapshot cursor.');
    }
    return { cursor: value.cursor, streamId: value.streamId };
  };

  const handle = (data: unknown, epoch: number) => {
    if (stopped || epoch !== attempt) return;
    let frame: EventStreamFrame;
    try {
      const text = typeof data === 'string' ? data : String(data);
      if (Buffer.byteLength(text) > MAX_FRAME_BYTES) throw new Error('The Host sent an oversized frame.');
      frame = JSON.parse(text) as EventStreamFrame;
    } catch {
      options.log.write('shell.events.invalid', {});
      closeSocket();
      schedule();
      return;
    }
    if (!frame || typeof frame !== 'object' || typeof frame.kind !== 'string') {
      options.log.write('shell.events.invalid', {});
      closeSocket();
      schedule();
      return;
    }
    if (frame.kind === 'ready') {
      subscribed = true;
      backoff = RECONNECT_MIN_MS;
      options.log.write('shell.events.subscribed', { cursor: frame.cursor, streamId: frame.streamId });
      options.onSubscribed?.(frame.cursor, frame.streamId);
      return;
    }
    if (frame.kind === 'events') {
      if (!snapshot || !decimal(frame.cursor) || BigInt(frame.cursor) <= BigInt(snapshot.cursor)
          || !Array.isArray(frame.events)
          || frame.events.some(event => !event || typeof event.type !== 'string' || typeof event.entityId !== 'string')) {
        options.log.write('shell.events.invalid', {});
        closeSocket();
        schedule();
        return;
      }
      for (const event of frame.events) {
        // A shell that cannot read a fact still acknowledges the page it read.
        try { options.onEvent(event); } catch (error) {
          options.log.write('shell.events.failed', { message: error instanceof Error ? error.message : String(error) });
        }
      }
      if (stopped || epoch !== attempt) return;
      // Reconnect after this page even if the socket drops before the ACK reaches the Host.
      snapshot = { streamId: snapshot.streamId, cursor: frame.cursor };
      // The Host holds the next page back until this page is acknowledged.
      try { socket?.send(JSON.stringify({ kind: 'ack', cursor: frame.cursor })); } catch { /* the socket is already gone */ }
      return;
    }
    if (frame.kind === 'resync') {
      // The cursor or the stream is stale: a new snapshot is the only way back.
      options.log.write('shell.events.resync', { reason: frame.reason });
      options.onResync?.(frame.reason);
      snapshot = undefined;
      closeSocket();
      schedule();
      return;
    }
    if (frame.kind === 'access') {
      // The session was revoked: the shell stops announcing and stops listening.
      options.log.write('shell.events.access', { state: frame.state });
      options.onAccess?.(frame.state);
      stop();
      return;
    }
    if (frame.kind === 'reload') {
      // The plugin graph changed: the old graph hash is worth nothing any more.
      options.log.write('shell.events.reload', {});
      options.onReload?.();
      snapshot = undefined;
      closeSocket();
      schedule();
    }
  };

  const open = (graph: string, envelope: { cursor: string; streamId: string }, epoch: number) => {
    // The shell holds one connection of this identity: the old one is released first.
    closeSocket();
    const url = new URL('/api/events', options.origin);
    url.protocol = options.origin.startsWith('https:') ? 'wss:' : 'ws:';
    url.search = new URLSearchParams({ cursor: envelope.cursor, streamId: envelope.streamId, graph }).toString();
    const current = new WebSocket(url, {
      origin: options.origin, headers: { Cookie: options.cookie }, agent: deploymentAgent(options),
    });
    socket = current;
    current.on('message', data => handle(data, epoch));
    current.on('error', () => { /* the close owns the retry */ });
    current.on('close', () => {
      if (socket === current) { socket = undefined; subscribed = false; }
      if (!stopped && epoch === attempt) schedule();
    });
  };

  const subscribe = async () => {
    if (stopped) return;
    const epoch = ++attempt;
    try {
      const graph = await readGraph();
      if (stopped || epoch !== attempt) return;
      // A lost connection resumes from the latest handled page. A resync takes a new snapshot.
      if (!snapshot) {
        snapshot = await readSnapshot(graph);
        if (stopped || epoch !== attempt) return;
        options.log.write('shell.events.snapshot', { cursor: snapshot.cursor, streamId: snapshot.streamId });
      }
      open(graph, snapshot, epoch);
    } catch (error) {
      if (stopped || epoch !== attempt) return;
      const message = error instanceof Error ? error.message : String(error);
      // A session the Host no longer accepts is not retried: the shell has nothing to announce.
      if (/answered its .* with (401|403)/.test(message)) {
        options.log.write('shell.events.access', { state: 'unauthenticated' });
        options.onAccess?.('unauthenticated');
        stop();
        return;
      }
      options.log.write('shell.events.failed', { message });
      schedule();
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    attempt++;
    if (timer) { clearTimeout(timer); timer = undefined; }
    closeSocket();
    options.log.write('shell.events.stopped', {});
  };

  return {
    get subscribed() { return subscribed; },
    start() {
      if (stopped || socket || timer) return;
      void subscribe();
    },
    stop,
  };
}
