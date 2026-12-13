import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { slowQueryTimeouts } from './command-timeouts.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
// Mirrors MODELS_DEV_MAX_RESPONSE_BYTES in the pinned CC Switch upstream.
const MAX_MODELS_DEV_BYTES = 32 * 1024 * 1024;
const MAX_EVENT_BYTES = 1536 * 1024;
const MAX_EVENTS = 256;
const MAX_PENDING = 32;
const CALL_TIMEOUT = 60_000;
const POLL_TIMEOUT = 15_000;
const POLL_GAP = POLL_TIMEOUT + 5_000;
const NATIVE_ORIGINS = new Set(['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']);

interface Call {
  id: number;
  command: string;
  args: Record<string, unknown>;
}

interface RelayEvent {
  event: string;
  payload: unknown;
}

interface PendingCall {
  call: Call;
  dispatched: boolean;
  complete(error: Error | undefined, result?: unknown): void;
}

interface StoredEvent extends RelayEvent {
  cursor: number;
  bytes: number;
}

export interface Relay {
  port: number;
  token: string;
  ready: Promise<void>;
  isResponsive(): boolean;
  hasPendingWrites(): boolean;
  checkReady(timeoutMs: number): Promise<boolean>;
  invoke(command: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  events(after: number): { cursor: number; events: RelayEvent[] };
  close(): void;
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function commandResult(command: string, message: Record<string, unknown>): unknown {
  if (message.encoding === undefined) return message.result;
  if (message.encoding !== 'gzip+base64' || command !== 'fetch_models_dev' || typeof message.result !== 'string') {
    throw new Error('Unsupported CC Switch command result encoding');
  }
  try {
    const bytes = gunzipSync(Buffer.from(message.result, 'base64'), { maxOutputLength: MAX_MODELS_DEV_BYTES });
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('CC Switch 模型目录无法解压，或超出 32 MiB 上限。');
  }
}

async function readMessage(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw new Error('CC Switch relay message is too large');
    chunks.push(chunk);
  }
  const message: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new Error('Invalid CC Switch relay message');
  }
  return message as Record<string, unknown>;
}

/** Local transport between the Aork plugin and the JS page inside the bundled Tauri process. */
export async function startRelay(): Promise<Relay> {
  const secret = randomBytes(32);
  const token = secret.toString('hex');
  const pending = new Map<number, PendingCall>();
  const storedEvents: StoredEvent[] = [];
  let storedBytes = 0;
  let cursor = 0;
  let nextCallId = 0;
  let port = 0;
  let closed = false;
  let latestPoll: number | undefined;
  let answerPoll: ((call?: Call) => void) | undefined;
  let markReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => {});

  function dispatch() {
    if (!answerPoll) return;
    for (const entry of pending.values()) {
      if (entry.dispatched) continue;
      entry.dispatched = true;
      answerPoll(entry.call);
      break;
    }
  }

  const server = createServer({
    connectionsCheckingInterval: 1_000,
    headersTimeout: 5_000,
    maxHeaderSize: 8 * 1024,
    requestTimeout: 15_000,
  }, async (request, response) => {
    const origin = request.headers.origin;
    if (!origin || !NATIVE_ORIGINS.has(origin) || request.headers.host !== `127.0.0.1:${port}`) {
      send(response, 403, { error: 'Forbidden' });
      return;
    }
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    if (request.method !== 'POST' || request.url !== '/relay') {
      send(response, 404, { error: 'Unknown relay endpoint' });
      return;
    }
    if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
      send(response, 413, { error: 'CC Switch relay message is too large' });
      return;
    }

    let message: Record<string, unknown>;
    try {
      request.setTimeout(5_000, () => request.destroy());
      message = await readMessage(request);
      request.setTimeout(0);
    } catch {
      if (!response.destroyed) send(response, 400, { error: 'Invalid CC Switch relay message' });
      return;
    }
    if (typeof message.token !== 'string' || !/^[0-9a-f]{64}$/.test(message.token)
      || !timingSafeEqual(secret, Buffer.from(message.token, 'hex'))) {
      send(response, 403, { error: 'Forbidden' });
      return;
    }
    if (closed) {
      send(response, 503, { error: 'CC Switch relay is stopped' });
      return;
    }

    if (message.type === 'poll') {
      if (answerPoll) {
        send(response, 409, { error: 'CC Switch is already connected' });
        return;
      }
      latestPoll = Date.now();
      const release = () => {
        clearTimeout(timeout);
        answerPoll = undefined;
        response.removeListener('close', release);
      };
      const timeout = setTimeout(() => answerPoll?.(), POLL_TIMEOUT);
      response.once('close', release);
      answerPoll = (call) => {
        release();
        send(response, 200, { call, closed });
      };
      markReady();
      dispatch();
      return;
    }

    if (message.type === 'result' && typeof message.id === 'number' && typeof message.ok === 'boolean') {
      const entry = pending.get(message.id);
      if (entry?.dispatched) {
        if (message.ok) {
          try { entry.complete(undefined, commandResult(entry.call.command, message)); }
          catch (error) { entry.complete(error instanceof Error ? error : new Error('Invalid CC Switch command result')); }
        } else {
          const detail = typeof message.error === 'string' ? message.error : 'CC Switch rejected the command';
          entry.complete(new Error(detail));
        }
      }
      send(response, 200, {});
      return;
    }

    if (message.type === 'event' && typeof message.event === 'string' && /^[\w:-]{1,100}$/.test(message.event)) {
      const bytes = Buffer.byteLength(JSON.stringify(message.payload ?? null));
      if (bytes <= MAX_EVENT_BYTES) {
        cursor += 1;
        storedEvents.push({ cursor, event: message.event, payload: message.payload, bytes });
        storedBytes += bytes;
        while (storedEvents.length > MAX_EVENTS || storedBytes > MAX_EVENT_BYTES) {
          storedBytes -= storedEvents.shift()?.bytes ?? 0;
        }
      }
      send(response, 200, {});
      return;
    }

    send(response, 400, { error: 'Invalid CC Switch relay message' });
  });
  server.maxConnections = 12;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('CC Switch relay did not open a loopback port');
  }
  port = address.port;

  function invoke(command: string, args: Record<string, unknown>, timeoutMs: number, reserved = false): Promise<unknown> {
    if (closed) return Promise.reject(new Error('CC Switch relay is stopped'));
    if (pending.size >= MAX_PENDING + (reserved ? 1 : 0)) return Promise.reject(new Error('CC Switch has too many pending commands'));
    if (Buffer.byteLength(JSON.stringify(args)) > MAX_BODY_BYTES) {
      return Promise.reject(new Error('CC Switch command is too large'));
    }
    const id = ++nextCallId;
    return new Promise((resolve, reject) => {
      const complete = (error: Error | undefined, result?: unknown) => {
        pending.delete(id);
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(result);
      };
      // A browser can stop waiting, but the Host must keep the program maintenance lock
      // until the native installer actually returns or the native process has stopped.
      const timeout = command === 'run_tool_lifecycle_action' ? undefined
        : setTimeout(() => complete(new Error(`CC Switch did not respond to ${command}`)), timeoutMs);
      pending.set(id, { call: { id, command, args }, dispatched: false, complete });
      dispatch();
    });
  }

  return {
    port,
    token,
    ready,
    isResponsive: () => !closed && latestPoll !== undefined && Date.now() - latestPoll <= POLL_GAP,
    hasPendingWrites() {
      // The pinned upstream exposes install and proxy changes as commands. Unknown verbs are
      // conservatively treated as mutations once the native process has received them.
      for (const entry of pending.values()) {
        if (entry.dispatched && !/^(?:get|list|probe|prepare)_/.test(entry.call.command)) return true;
      }
      return false;
    },
    checkReady(timeoutMs) {
      return invoke('get_init_error', {}, timeoutMs, true).then(result => result === null, () => false);
    },
    invoke(command, args = {}, timeoutMs = slowQueryTimeouts(command, args)?.relayMs ?? CALL_TIMEOUT) {
      return invoke(command, args, timeoutMs);
    },
    events(after) {
      const start = after > cursor ? 0 : after;
      return {
        cursor,
        events: storedEvents.filter((event) => event.cursor > start).map(({ event, payload }) => ({ event, payload })),
      };
    },
    close() {
      if (closed) return;
      closed = true;
      const error = new Error('CC Switch relay is stopped');
      answerPoll?.();
      rejectReady(error);
      for (const entry of pending.values()) entry.complete(error);
      server.close();
      server.closeIdleConnections();
    },
  };
}
