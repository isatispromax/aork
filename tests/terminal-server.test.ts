import { afterEach, expect, test, vi } from 'vitest';
import { access, readFile } from 'node:fs/promises';
import type { ServerPluginContext } from '@aork/sdk/server';
import type { PtyHooks } from '../plugins/terminal/src/launch.js';
import { activate } from '../plugins/terminal/src/server.js';

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(async () => '/bin/sh\n/bin/bash\n'),
  access: vi.fn(async () => {}),
}));
const startup = vi.fn<(hooks: PtyHooks) => void>(hooks => hooks.ready({ tty: '/dev/pts/2', supervisor: 80, shell: 81 }));
const spawn = vi.fn();
const close = vi.fn();
vi.mock('../plugins/terminal/src/launch.js', async importOriginal => ({
  ...await importOriginal<typeof import('../plugins/terminal/src/launch.js')>(),
  PtyTerminal: class {
    constructor(_options: unknown, hooks: PtyHooks) {
      spawn();
      queueMicrotask(() => startup(hooks));
    }
    resize() {}
    close = close;
  },
}));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

function terminalHost(platform: NodeJS.Platform) {
  vi.stubGlobal('process', { ...process, platform, env: { SHELL: '/bin/bash' } });
  let shells!: () => Promise<unknown>;
  let create!: (payload: unknown) => Promise<unknown>;
  activate({
    query(name: string, handler: { execute: typeof shells }) {
      if (name === 'terminal.shells') shells = handler.execute;
    },
    command(name: string, handler: { execute: typeof create }) {
      if (name === 'terminal.create') create = handler.execute;
    },
    requireCapability() {}, resource() {}, lifecycleGuard() {}, effect() {},
  } as unknown as ServerPluginContext);
  return { shells, create };
}

test('a Linux Host offers its login shells and starts the default shell', async () => {
  const { shells, create } = terminalHost('linux');
  await expect(create({ terminalId: crypto.randomUUID() })).resolves.toMatchObject({ state: 'running', shell: '/bin/bash' });
  await expect(shells()).resolves.toMatchObject({ default: '/bin/bash', shells: [{ path: '/bin/sh' }, { path: '/bin/bash' }] });
  await expect(create({ terminalId: crypto.randomUUID(), shell: '/bin/echo' })).rejects.toMatchObject({ code: 'TERMINAL_SHELL_UNKNOWN' });
});

test('a Host without a terminal launcher offers no shells and rejects creation', async () => {
  const { shells, create } = terminalHost('win32');
  await expect(shells()).resolves.toEqual({ default: '', shells: [] });
  await expect(create({ terminalId: crypto.randomUUID() })).rejects.toMatchObject({ code: 'TERMINAL_PLATFORM_UNSUPPORTED' });
});

test('a missing Linux launcher or shell list gives a specific error instead of a platform refusal', async () => {
  const { create } = terminalHost('linux');
  vi.mocked(access).mockRejectedValueOnce(new Error('missing'));
  await expect(create({ terminalId: crypto.randomUUID() })).rejects.toMatchObject({
    code: 'TERMINAL_START_FAILED', message: expect.stringContaining('/usr/bin/script'),
  });
  vi.mocked(readFile).mockRejectedValueOnce(new Error('missing'));
  await expect(create({ terminalId: crypto.randomUUID() })).rejects.toMatchObject({
    code: 'TERMINAL_START_FAILED', message: expect.stringContaining('/etc/shells'),
  });
  expect(startup).not.toHaveBeenCalled();
});

test('a startup diagnostic is not a ready terminal, and a failed start releases the tab for retry', async () => {
  const { create } = terminalHost('linux');
  const terminalId = crypto.randomUUID();
  startup.mockImplementationOnce(hooks => {
    hooks.output(Buffer.from('no pseudo-terminal available'));
    setImmediate(() => hooks.exit(1));
  });
  await expect(create({ terminalId })).rejects.toMatchObject({ code: 'TERMINAL_START_FAILED' });
  expect(close).toHaveBeenCalledTimes(1);
  await expect(create({ terminalId })).resolves.toMatchObject({ state: 'running' });
});

test('a refused spawn leaves the tab free and concurrent retries launch only one shell', async () => {
  const { create } = terminalHost('linux');
  const terminalId = crypto.randomUUID();
  spawn.mockImplementationOnce(() => { throw new Error('spawn EPERM'); });
  await expect(create({ terminalId })).rejects.toMatchObject({ code: 'TERMINAL_START_FAILED' });
  const attempts = await Promise.allSettled([create({ terminalId }), create({ terminalId })]);
  expect(attempts).toMatchObject([
    { status: 'fulfilled', value: { state: 'running' } },
    { status: 'rejected', reason: { code: 'TERMINAL_EXISTS' } },
  ]);
  expect(startup).toHaveBeenCalledTimes(1);
});
