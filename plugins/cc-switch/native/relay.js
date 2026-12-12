const tauri = window.__TAURI__;
const events = [
  'configLoadError',
  'tool-lifecycle-progress',
  'provider-switched',
  'proxy-flags-changed',
  'proxy-official-warning',
  'proxy-loopback-hijacked',
  'profile-applied',
  'universal-provider-synced',
];

async function encodeCatalog(catalog) {
  const stream = new Blob([catalog]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  const chunkSize = 32_768;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function discover() {
  const directory = await tauri.path.appLocalDataDir();
  const file = await tauri.path.join(directory, 'relay.json');
  const response = await fetch(tauri.core.convertFileSrc(file), { cache: 'no-store' });
  if (!response.ok) throw new Error(`Could not read Aork relay connection (${response.status})`);
  const { port, token } = await response.json();
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) {
    throw new Error('Invalid Aork relay connection');
  }
  return { endpoint: `http://127.0.0.1:${port}/relay`, token };
}

async function run() {
  await tauri.window.getCurrentWindow().hide().catch(() => {});
  const { endpoint, token } = await discover();
  const post = async (message) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ ...message, token }),
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) throw new Error(`Aork relay rejected the request (${response.status})`);
    return response.json();
  };

  async function respond(call) {
    let response;
    try {
      const result = await tauri.core.invoke(call.command, call.args);
      if (call.command === 'fetch_models_dev' && typeof result === 'string' && typeof CompressionStream === 'function') {
        response = { type: 'result', id: call.id, ok: true, encoding: 'gzip+base64', result: await encodeCatalog(result) };
      } else {
        response = { type: 'result', id: call.id, ok: true, result };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
      response = { type: 'result', id: call.id, ok: false, error: message };
    }
    await post(response).catch(async (error) => {
      // The command already ran. Retry delivery of its result without submitting the command again.
      if (new TextEncoder().encode(JSON.stringify(response)).byteLength > 4 * 1024 * 1024 - 128) {
        await post({ type: 'result', id: call.id, ok: false, error: 'CC Switch command result is too large' });
      } else {
        console.error(error);
        await post(response);
      }
    });
  }

  await Promise.all(events.map((event) => tauri.event.listen(event, ({ payload }) => {
    void post({ type: 'event', event, payload }).catch(console.error);
  })));

  let failures = 0;
  while (failures < 5) {
    try {
      const { call, closed } = await post({ type: 'poll' });
      if (closed) break;
      failures = 0;
      if (call) void respond(call).catch(console.error);
    } catch (error) {
      console.error(error);
      failures += 1;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

void run().catch(async (error) => {
  console.error(error);
  await tauri.core.invoke('plugin:log|log', { level: 5, message: String(error), location: 'aork-relay' }).catch(console.error);
}).finally(() => tauri.core.invoke('plugin:process|exit', { code: 0 }).catch(console.error));
