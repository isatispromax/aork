import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdirSync, statSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

// Exercise both scripts and the actual archive without requiring a Linux SSH
// server. Model an existing Host whose process owns the running.lock lock.
const bootstrap = readFileSync('dist/deploy/bootstrap.sh', 'utf8');
const archive = readFileSync('dist/deploy/aork-ssh.tar.gz');
const ip = '192.168.10.8';
const origin = 'https://' + ip + ':6688';
let home: string, dest: string;
function script(path: string, body: string) {
  writeFileSync(path, '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aork installer '));
  dest = join(home, '.local/share/aork/6688');
  mkdirSync(join(dest, 'bin'), { recursive: true });
  script(join(home, 'id'), 'echo 1000');
  script(join(home, 'uname'), 'if [ "$1" = -m ]; then echo x86_64; else echo Linux; fi');
  script(join(home, 'getconf'), 'echo "glibc 2.36"');
  script(join(home, 'flock'), '[ "$2" = 9 ]');
  if (process.platform === 'darwin') script(join(home, 'sha256sum'), 'exec shasum -a 256 "$@"');
  writeFileSync(join(dest, 'origin'), origin + '\n');
  writeFileSync(join(dest, 'startup.log'), '{"event":"host.listening"}\n');
  script(join(dest, 'start.sh'), 'exit 1');
  script(join(dest, 'bin/node'), `
    [ "$1" = grant.mjs ] && [ "$2" = '${origin}' ] &&
      [ "$3" = cert.pem ] && [ "$4" = startup.log ] || exit 1
    echo "AORK_READY $5"
  `);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function deploy(address = ip, kind = 'desktop', input = archive) {
  const result = spawnSync('sh', ['-c', bootstrap, 'aork', address, '6688', kind], {
    input, encoding: 'utf8', cwd: home, timeout: 8000,
    env: { ...process.env, HOME: home, PATH: join(home, 'bin') + ':' + home + ':' + process.env.PATH },
  });
  expect(result.error).toBeUndefined();
  expect(readdirSync(join(dest, '..')).filter(item => item.startsWith('.deploy-'))).toEqual([]);
  expect(readFileSync(join(dest, 'origin'), 'utf8')).toBe(origin + '\n');
  return { status: result.status, lines: result.stdout.trim().split('\n') };
}

test.each(['mobile', 'desktop'])('reuses a running installation for %s without restarting it', kind => {
  expect(deploy(ip, kind)).toEqual({ status: 0, lines: [
    'AORK_STAGE check', 'AORK_STAGE upload', 'AORK_STAGE start', 'AORK_STAGE authorize', 'AORK_READY ' + kind,
  ] });
});
test('refuses corrupt input and a different origin before touching a running installation', () => {
  expect(deploy(ip, 'mobile', archive.subarray(0, 100)).lines.at(-1)).toBe('AORK_ERROR archive');
  expect(deploy('192.168.10.9').lines.at(-1)).toBe('AORK_ERROR conflict');
  // Invalid requests are rejected before the shell reads the archive.
  expect(deploy('127.0.0.1', 'desktop', Buffer.alloc(0)).lines.at(-1)).toBe('AORK_ERROR address');
  expect(deploy(ip, 'unknown', Buffer.alloc(0)).lines.at(-1)).toBe('AORK_ERROR authorize');
});

test('first install stages both add-ons and starts a private HTTPS Host at the requested address', () => {
  rmSync(dest, { recursive: true });
  // Use the real tarball, installer, openssl and generated launcher. Stand in
  // for the Linux compiler, bind probe, user service and installed Node.
  script(join(home, 'flock'), 'if [ "$2" = running.lock ]; then shift 2; exec "$@"; fi');
  script(join(home, 'python3'), 'cat >/dev/null; [ "$2:$3" = "192.168.10.8:6688" ]');
  script(join(home, 'loginctl'), 'echo yes');
  script(join(home, 'systemd-run'), '[ "$5" = /bin/sh ]; exec "$5" "$6"');
  if (process.platform === 'darwin') script(join(home, 'mv'), '[ "$1" = -T ]; shift; exec /bin/mv "$@"');
  const gyp = join(home, 'lib/node_modules/npm/node_modules/node-gyp/bin');
  mkdirSync(gyp, { recursive: true });
  writeFileSync(join(gyp, 'node-gyp.js'), '');
  mkdirSync(join(home, 'include/node'), { recursive: true });
  writeFileSync(join(home, 'include/node/node.h'), '');
  mkdirSync(join(home, 'bin'));
  script(join(home, 'bin/node'), `
    case "$1" in
      --version) echo v24.22.3 ;;
      */node-gyp.js) [ -f binding.gyp ]; basename "$PWD" >> "$HOME/built" ;;
      -e) [ -f dist/server/main.mjs ] ;;
      dist/server/main.mjs)
        echo "$@" > args
        echo '{"event":"host.listening"}' ;;
      grant.mjs) [ "$2" = "$(cat origin)" ]; echo "AORK_READY $5" ;;
      *) exit 1 ;;
    esac
  `);
  const result = deploy();
  expect(result).toEqual({ status: 0, lines: [
    'AORK_STAGE check', 'AORK_STAGE upload', 'AORK_STAGE runtime', 'AORK_STAGE native',
    'AORK_STAGE start', 'AORK_STAGE authorize', 'AORK_READY desktop',
  ] });
  expect(readFileSync(join(home, 'built'), 'utf8')).toBe('better-sqlite3\nfs-ext\n');
  expect(readFileSync(join(dest, 'args'), 'utf8')).toContain(
    '--host ' + ip + ' --port 6688 --public-origin ' + origin + ' --tls-key key.pem --tls-cert cert.pem');
  expect(new X509Certificate(readFileSync(join(dest, 'cert.pem'))).checkIP(ip)).toBe(ip);
  expect(statSync(join(dest, 'key.pem')).mode & 0o077).toBe(0);
});
