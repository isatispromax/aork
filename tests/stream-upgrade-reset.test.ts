import { expect, test } from 'vitest';
import { snapshotHost as fixture } from './fixtures/snapshot-host.js';
import { connect } from 'node:net';

test('a client that resets the stream handshake leaves the host running', async () => {
  const f = await fixture();
  try {
    const port = Number(new URL(f.host.url).port);
    const socket = connect(port, '127.0.0.1');
    // The client side of a reset is expected noise for this test.
    socket.on('error', () => {});
    await new Promise<void>(resolve => socket.once('connect', () => resolve()));
    socket.write(`GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    socket.resetAndDestroy();
    await new Promise(resolve => setTimeout(resolve, 250));
    const response = await fetch(`${f.host.url}/api/bootstrap`, { headers: { Cookie: f.cookie } });
    expect(response.status).toBe(200);
  } finally { await f.close(); }
});
