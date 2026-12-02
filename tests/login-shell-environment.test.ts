import { afterEach, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** A login shell the SDK can run: by default the script ignores the command it is handed and
 * prints its own answer, so the capture can be steered exactly. */
async function loginShell(source: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aork-login-shell-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'login-shell.sh');
  await writeFile(file, source, { mode: 0o700 });
  return file;
}

/** A fresh SDK module: the capture is cached inside it, so each case needs its own. */
async function freshSdk(): Promise<typeof import('@aork/sdk/server')> {
  return await import('@aork/sdk/server');
}

test('the login shell environment is read between its markers, and the noise around them is not read as a variable', async () => {
  const file = await loginShell(`#!/bin/sh
printf 'Welcome to the account\\n'
printf '\\0__AORK_SHELL_ENV_START__\\0'
printf 'AORK_TEST_PATH=/opt/aork/bin\\0'
printf 'AORK_TEST_EQUALS=left=middle=right\\0'
printf 'AORK_TEST_EMPTY=\\0'
printf '\\0__AORK_SHELL_ENV_END__\\0'
printf 'Goodbye\\n'
`);
  vi.stubEnv('SHELL', file);
  const { resolveLoginShellEnvironment, pickEnvironment } = await freshSdk();
  const environment = await resolveLoginShellEnvironment();
  expect(environment.AORK_TEST_PATH).toBe('/opt/aork/bin');
  // A value that contains an equals sign keeps everything after the first one.
  expect(environment.AORK_TEST_EQUALS).toBe('left=middle=right');
  expect(environment.AORK_TEST_EMPTY).toBe('');
  // The banner before and after the markers is never a variable.
  expect(Object.keys(environment)).not.toContain('Welcome to the account');
  expect(Object.keys(environment)).not.toContain('Goodbye');
  expect(Object.keys(environment).every(name => name.startsWith('AORK_TEST_'))).toBe(true);
  // The named subset keeps only what was asked for.
  expect(pickEnvironment(environment, ['AORK_TEST_PATH'])).toEqual({ AORK_TEST_PATH: '/opt/aork/bin' });
  expect(pickEnvironment(environment, ['AORK_TEST_MISSING'])).toEqual({});
}, 30_000);

test('a shell that prints no environment falls back to the Host own environment', async () => {
  const file = await loginShell(`#!/bin/sh
printf 'no environment here\\n'
`);
  vi.stubEnv('SHELL', file);
  vi.stubEnv('AORK_HOST_ONLY', 'host-value');
  const { resolveLoginShellEnvironment } = await freshSdk();
  const environment = await resolveLoginShellEnvironment();
  expect(environment.AORK_HOST_ONLY).toBe('host-value');
  expect(environment.AORK_TEST_PATH).toBeUndefined();
}, 30_000);

test('a shell that hangs is stopped and the Host own environment is used instead', async () => {
  const file = await loginShell(`#!/bin/sh
sleep 60
`);
  vi.stubEnv('SHELL', file);
  vi.stubEnv('AORK_HOST_ONLY', 'host-value');
  const { resolveLoginShellEnvironment } = await freshSdk();
  const started = Date.now();
  const environment = await resolveLoginShellEnvironment();
  expect(Date.now() - started).toBeLessThan(20_000);
  expect(environment.AORK_HOST_ONLY).toBe('host-value');
}, 30_000);

test('one capture serves the launches that follow it, until it is too old', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-login-shell-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const counter = join(directory, 'captures');
  const file = join(directory, 'login-shell.sh');
  await writeFile(file, `#!/bin/sh
printf 'x' >> ${JSON.stringify(counter)}
printf '\\0__AORK_SHELL_ENV_START__\\0'
printf 'AORK_TEST_PATH=/opt/aork/bin\\0'
printf '\\0__AORK_SHELL_ENV_END__\\0'
`, { mode: 0o700 });
  vi.stubEnv('SHELL', file);
  const { resolveLoginShellEnvironment } = await freshSdk();
  const first = await resolveLoginShellEnvironment();
  const second = await resolveLoginShellEnvironment();
  expect(second).toEqual(first);
  // Concurrent callers share the one capture as well.
  const [third, fourth] = await Promise.all([resolveLoginShellEnvironment(), resolveLoginShellEnvironment()]);
  expect(third).toEqual(first);
  expect(fourth).toEqual(first);
  expect((await readFile(counter, 'utf8')).length).toBe(1);
}, 30_000);

test('the login shell is invoked with -ilc and a command that prints the environment between the markers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aork-login-shell-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const handed = join(directory, 'arguments');
  // Unlike the steered answers above, this shell records the arguments it was handed and really
  // runs the command it was given, so the case checks the invocation itself. The injection is a
  // variable only the command string's /usr/bin/env -0 can report, never the Host own environment.
  const file = await loginShell(`#!/bin/sh
for argument in "$@"; do printf '%s\\n' "$argument" >> ${JSON.stringify(handed)}; done
AORK_FAKE_SHELL_INJECTION=only-the-command-sees-this /bin/sh -c "$2"
`);
  vi.stubEnv('SHELL', file);
  const { resolveLoginShellEnvironment } = await freshSdk();
  const environment = await resolveLoginShellEnvironment();
  const received = (await readFile(handed, 'utf8')).split('\n').filter(argument => argument.length > 0);
  // Exactly one flag and the command string reach the login shell.
  expect(received).toHaveLength(2);
  expect(received[0]).toBe('-ilc');
  // The command string prints the environment NUL-separated between the two markers.
  expect(received[1]).toContain('/usr/bin/env -0');
  expect(received[1]).toContain('__AORK_SHELL_ENV_START__');
  expect(received[1]).toContain('__AORK_SHELL_ENV_END__');
  // The capture comes from the command really running: the injection reaches it only through the
  // /usr/bin/env -0 that command string runs.
  expect(environment.AORK_FAKE_SHELL_INJECTION).toBe('only-the-command-sees-this');
}, 30_000);
