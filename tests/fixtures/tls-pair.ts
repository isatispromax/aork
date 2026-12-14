import { Agent, type Server } from 'node:https';
import { duplexPair } from 'node:stream';
import { connect, type ConnectionOptions } from 'node:tls';
import { vi } from 'vitest';

/** Replace TCP only. The client and server still perform an actual TLS handshake,
 * certificate verification and normal HTTPS/WSS requests, without a listening port. */
export function pairHttps(server: Server) {
  const mock = vi.spyOn(Agent.prototype, 'createConnection').mockImplementation(options => {
    const [client, peer] = duplexPair();
    server.emit('connection', peer);
    return connect({ ...options as ConnectionOptions, socket: client });
  });
  return () => mock.mockRestore();
}
