import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flockSync } from 'fs-ext';
import { afterEach, beforeEach, expect, test } from 'vitest';

// Run the actual client bootstrap with an isolated SSH account. No network,
// running Host or package manager is required for release checks and refusals.
const bootstrap = readFileSync('dist/deploy/bootstrap.sh', 'utf8');
const archive = 'dist/deploy/aork-ssh.tar.gz';
const ip = '192.168.10.8';
const origin = `https://${ip}:6688`;
const oldest = '1000000000000';
const newest = '9000000000000';
let home: string, dest: string, pin: string;

function stub(file: string, body: string) {
  writeFileSync(file, '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aork SSH release '));
  dest = join(home, '.local/share/aork/6688');
  mkdirSync(join(dest, 'bin'), { recursive: true });
  mkdirSync(join(dest, 'data'));
  stub(join(home, 'id'), 'echo 1000');
  stub(join(home, 'uname'), 'if [ "$1" = -m ]; then echo x86_64; else echo Linux; fi');
  stub(join(home, 'getconf'), 'echo "glibc 2.36"');
  stub(join(home, 'flock'), '[ "$2" = 9 ]');
  if (process.platform === 'darwin') stub(join(home, 'sha256sum'), 'exec shasum -a 256 "$@"');
  for (const program of ['start.sh', 'bin/node']) {
    stub(join(dest, program), 'touch "$HOME/unexpected-start"; exit 1');
  }
  writeFileSync(join(dest, 'origin'), origin + '\n');
  writeFileSync(join(dest, 'startup.log'), 'private-launch-link\n');
  execFileSync('openssl', [
    'req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=Aork Host', '-addext', 'subjectAltName=IP:' + ip,
    '-keyout', join(dest, 'key.pem'), '-out', join(dest, 'cert.pem'),
  ], { stdio: 'ignore' });
  const certificate = new X509Certificate(readFileSync(join(dest, 'cert.pem')));
  pin = createHash('sha256').update(certificate.raw).digest('base64url');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function invoke(client: 'mobile' | 'desktop', args: string[], input?: string, allowStart = false) {
  // An early refusal can leave the entire archive unread. A file descriptor
  // lets us observe the remote status without a local write-side EPIPE.
  const fd = openSync(input ?? '/dev/null', 'r');
  try {
    const result = spawnSync('sh', ['-c', bootstrap, 'aork', ip, '6688', client, ...args], {
      stdio: [fd, 'pipe', 'pipe'], cwd: home, encoding: 'utf8', timeout: 8000,
      env: { ...process.env, HOME: home, PATH: home + ':' + process.env.PATH },
    });
    expect(result.error).toBeUndefined();
    expect(result.stdout).not.toContain('private-launch-link');
    if (!allowStart) expect(result.stdout).not.toMatch(/AORK_(READY|UPDATED)|AORK_STAGE (stop|backup|switch|start|authorize)/);
    expect(existsSync(join(home, 'unexpected-start'))).toBe(false);
    expect(readdirSync(join(dest, '..')).filter(file => file.startsWith('.deploy-'))).toEqual([]);
    return { status: result.status, lines: result.stdout.trim().split('\n') };
  } finally { closeSync(fd); }
}

function refused(result: ReturnType<typeof invoke>, code: string) {
  expect(result.status).toBe(1);
  expect(result.lines.at(-1)).toBe('AORK_ERROR ' + code);
}

test.each(['mobile', 'desktop'] as const)('%s checks the exact bundled release without uploading, granting or starting', client => {
  const manifest = execFileSync('tar', ['-xOzf', archive, 'release.txt'], { encoding: 'utf8' });
  expect(manifest).toMatch(/^\d+\.\d+\.\d+\+[a-f0-9]{12} \d{13}\n$/);
  const local = manifest.split(' ')[0]!;
  const alternate = local.split('+')[0] + (local.endsWith('+000000000000') ? '+111111111111' : '+000000000000');
  const release = join(dest, 'release.txt');
  const check = (remote: string, expected: string) => {
    const result = invoke(client, ['check', pin]);
    expect(result.status).toBe(0);
    expect(result.lines).not.toContain('AORK_STAGE upload');
    expect(result.lines.filter(line => line.startsWith('AORK_VERSION '))).toEqual([`AORK_VERSION ${remote} ${local} ${expected}`]);
  };
  check('legacy', 'available');
  expect(existsSync(release)).toBe(false);
  writeFileSync(release, `${local} ${newest}\n`);
  check(local, 'same');
  writeFileSync(release, `${alternate} ${oldest}\n`);
  check(alternate, 'available');
  // A second client selected another build after the first client checked.
  refused(invoke(client, ['update', 'legacy', pin], archive), 'stale');
  writeFileSync(release, `${alternate} ${newest}\n`);
  check(alternate, 'newer');
  refused(invoke(client, ['update', alternate, pin], archive), 'newer');
  const higher = '10.0.0+123456789abc';
  writeFileSync(release, `${higher} ${oldest}\n`);
  check(higher, 'newer');
  expect(readFileSync(release, 'utf8')).toBe(`${higher} ${oldest}\n`);
});

test('both check and update require the saved Host certificate and reject a different origin', () => {
  const otherPin = createHash('sha256').update('a different certificate').digest('base64url');
  refused(invoke('mobile', ['check', otherPin]), 'certificate');
  refused(invoke('desktop', ['update', 'legacy', otherPin], archive), 'certificate');
  writeFileSync(join(dest, 'origin'), 'https://192.168.10.9:6688\n');
  refused(invoke('desktop', ['check', pin]), 'conflict');
  rmSync(dest, { recursive: true });
  refused(invoke('mobile', ['check', pin]), 'missing');
  expect(existsSync(dest)).toBe(false);
});

test('corrupt archives and malformed release metadata never become legacy updates', () => {
  const damaged = join(home, 'truncated.tar.gz');
  writeFileSync(damaged, 'truncated');
  refused(invoke('mobile', ['update', 'legacy', pin], damaged), 'archive');
  const invalid = '0.1.0+000000000000 invalid-timestamp\n';
  writeFileSync(join(dest, 'release.txt'), invalid);
  refused(invoke('desktop', ['check', pin]), 'conflict');
  refused(invoke('mobile', ['update', 'legacy', pin], archive), 'conflict');
  expect(readFileSync(join(dest, 'release.txt'), 'utf8')).toBe(invalid);
});

// Exercise the actual staged payload and file swaps. The fake systemd service
// holds the same kernel lock as the real launcher, without opening a network port.
function simulateHost() {
  stub(join(home, 'flock'), 'if [ "$2" = running.lock ]; then shift 2; exec "$@"; fi');
  stub(join(home, 'loginctl'), 'echo yes');
  stub(join(home, 'systemd-run'), `
    if [ -f release.txt ]; then
      [ -f dist/server/main.mjs ] || exit 1
      echo new >> "$HOME/starts"
      if [ -e "$HOME/fail" ]; then
        echo changed > data/aork.sqlite
        rm -f data/plugin-enable-on-restart.json
        echo transient > data/aork.sqlite-wal
        echo '{"event":"host.failed"}' > host.log
        exit 0
      fi
    else
      [ -f dist/original ] || exit 1
      echo old >> "$HOME/starts"
    fi
    python3 -I -c '
import fcntl, time, json
from pathlib import Path
with open("running.lock", "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    Path("startup.log").write_text(json.dumps({"event":"host.listening"}, separators=(",",":")))
    for _ in range(160):
        if not Path("running.lock").exists(): break
        time.sleep(.05)
' </dev/null >/dev/null 2>&1 &
  `);
  stub(join(dest, 'bin/node'), `
    if [ "$1" = -e ]; then exit 0; fi
    [ -f "$1" ] && [ "$2" = '${origin}' ] && [ "$3" = cert.pem ] && [ "$4" = startup.log ] || exit 1
    case "$5" in
      probe) echo 'AORK_UPDATED ${pin}' ;;
      desktop) [ ! -e .update-pending ] && [ ! -e "$HOME/no-session" ] || exit 1
        echo 'AORK_READY YWJj v1.test.xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' ;;
      *) exit 1 ;;
    esac
  `);
  mkdirSync(join(dest, 'dist'));
  for (const file of ['dist/original', 'grant.mjs', 'data/aork.sqlite', 'data/plugin-enable-on-restart.json', 'data/workspace']) {
    writeFileSync(join(dest, file), 'original');
  }
}

test.each(['mobile', 'desktop'] as const)('%s switches a stopped legacy Host and preserves its data and keys', client => {
  simulateHost();
  const key = readFileSync(join(dest, 'key.pem'));
  const result = invoke(client, ['update', 'legacy', pin], archive, true);
  expect(result.lines.slice(-1)).toEqual([client === 'mobile' ? 'AORK_UPDATED ' + pin : 'AORK_READY YWJj v1.test.xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx']);
  expect(result.status).toBe(0);
  expect(result.lines).toContain('AORK_STAGE verify');
  expect(readFileSync(join(home, 'starts'), 'utf8')).toBe('new\n');
  expect(readFileSync(join(dest, 'start.sh'), 'utf8')).toContain('export AORK_SSH_UPDATE=1');
  expect(readFileSync(join(dest, 'key.pem'))).toEqual(key);
  expect(existsSync(join(dest, '.update-pending'))).toBe(false);
  for (const file of ['data/aork.sqlite', 'data/workspace']) expect(readFileSync(join(dest, file), 'utf8')).toBe('original');
  expect(invoke(client, ['check', pin]).lines.at(-1)).toMatch(/ same$/);
});

test('failed startup restores the previous binaries and SQLite snapshot before relaunching', () => {
  simulateHost();
  writeFileSync(join(home, 'fail'), '');
  const launcher = readFileSync(join(dest, 'start.sh'));
  const result = invoke('desktop', ['update', 'legacy', pin], archive, true);
  refused(result, 'rollback');
  expect(result.lines).toContain('AORK_STAGE rollback');
  expect(result.lines).not.toContain('AORK_STAGE authorize');
  expect(readFileSync(join(home, 'starts'), 'utf8')).toBe('new\nold\n');
  expect(readFileSync(join(dest, 'start.sh'))).toEqual(launcher);
  for (const name of ['release.txt', 'data/aork.sqlite-wal', '.update-pending']) expect(existsSync(join(dest, name))).toBe(false);
  for (const name of ['dist/original', 'grant.mjs', 'data/aork.sqlite', 'data/plugin-enable-on-restart.json', 'data/workspace']) {
    expect(readFileSync(join(dest, name), 'utf8')).toBe('original');
  }
});

test('failed desktop authorization after commit leaves the healthy installation online', () => {
  simulateHost();
  writeFileSync(join(home, 'no-session'), '');
  const result = invoke('desktop', ['update', 'legacy', pin], archive, true);
  refused(result, 'updated_auth');
  expect(result.lines).not.toContain('AORK_STAGE rollback');
  expect(readFileSync(join(home, 'starts'), 'utf8')).toBe('new\n');
  expect(invoke('desktop', ['check', pin]).lines.at(-1)).toMatch(/ same$/);
});

test('a concurrent maintenance command prevents all file swaps and launches', () => {
  simulateHost();
  const fd = openSync(join(dest, 'data/host.lock'), 'a');
  try {
    flockSync(fd, 'exnb');
    const result = invoke('mobile', ['update', 'legacy', pin], archive, true);
    refused(result, 'busy');
    expect(result.lines).not.toContain('AORK_STAGE switch');
    expect(existsSync(join(home, 'starts'))).toBe(false);
    expect(existsSync(join(dest, '.update-pending'))).toBe(false);
    expect(readFileSync(join(dest, 'dist/original'), 'utf8')).toBe('original');
  } finally { closeSync(fd); }
});

test('an unfinished recovery takes precedence over a partially moved launcher', () => {
  rmSync(join(dest, 'start.sh'));
  mkdirSync(join(dest, '.update-pending'));
  refused(invoke('desktop', ['check', pin]), 'recovery');
});

test.each(['idle', 'active', 'unsafe'] as const)('running Host responds %s to the local stop request', response => {
  // Use a connected Unix socket pair. The control messages and lock handoff
  // are real even on machines that cannot create a listening socket.
  const result = execFileSync('python3', ['-B', '-c', String.raw`
import fcntl, os, socket, sys, threading
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, 'deploy/ssh')
import update
os.chdir(sys.argv[1])
root = Path.cwd()
lock = open('running.lock', 'a')
fcntl.flock(lock, fcntl.LOCK_EX)
client, server = socket.socketpair()
def reply():
    with server, server.makefile('rb') as stream:
        assert stream.readline(16) == b'stop\n'
        server.sendall(sys.argv[2].encode() + b'\n')
        if sys.argv[2] == 'idle':
            lock.close()
thread = threading.Thread(target=reply, daemon=True)
thread.start()
with patch.object(socket.socket, 'connect') as connect, patch.object(socket, 'socket', return_value=client):
    try:
        with update.stopped(root):
            assert lock.closed
            print('idle')
    except update.Refused as error:
        assert not lock.closed
        print(error)
    connect.assert_called_once_with('./update.sock')
thread.join(2)
lock.close()
`, dest, response], { encoding: 'utf8', timeout: 5000 });
  expect(result.trim()).toBe(response);
});
