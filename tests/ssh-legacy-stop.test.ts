import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';

// Use a real isolated WAL database. The portable tests supply procfs metadata
// and a recording pidfd implementation, so no system process receives a signal.
const fixture = String.raw`
import json, os, signal, sqlite3, sys, tempfile
from pathlib import Path
sys.path.insert(0, 'deploy/ssh')
import legacy_stop as legacy

temp = tempfile.TemporaryDirectory(prefix='legacy ssh ')
dest = Path(temp.name)
data = dest / 'data'
data.mkdir()
(dest/'bin').mkdir()
(dest/'bin/node').touch()
(dest/'origin').write_text('https://192.168.10.8:6688\n')
(dest/'running.lock').touch()
lock = data / 'host.lock'
lock.touch()
args = ['bin/node', 'dist/server/main.mjs', 'serve', '--data-dir', 'data', '--distribution-dir',
        'dist', '--host', '192.168.10.8', '--port', '6688', '--public-origin', 'https://192.168.10.8:6688',
        '--tls-key', 'key.pem', '--tls-cert', 'cert.pem']
db = sqlite3.connect(data/'aork.sqlite', timeout=0)
db.execute('PRAGMA journal_mode=WAL')
db.execute('CREATE TABLE plugin_state (plugin TEXT, key TEXT, value TEXT)')
authorities = ['runtime-acp','runner-local','agent-profiles','cc-switch','providers-acp','workspace','terminal']
db.execute("INSERT INTO plugin_state VALUES ('@host/lifecycle', 'authoritiesSeen', ?)", (json.dumps(authorities),))
for table, state in [('plugin_runtime_hacp__operations','stopped'), ('plugin_workspace__claims','released'),
                     ('plugin_sessions__runs','stopped'), ('plugin_sessions__turns','completed')]:
    db.execute(f'CREATE TABLE {table} (record TEXT NOT NULL)')
    db.execute(f'INSERT INTO {table} VALUES (?)', (json.dumps({'state':state}),))
db.execute('CREATE TABLE plugin_bots__jobs (active INTEGER NOT NULL)')
db.commit()
`;

const simulated = fixture + String.raw`
legacy._PROC = dest/'proc'
proc = legacy._PROC/'32100'
(proc/'fd').mkdir(parents=True)
(proc/'cwd').symlink_to(dest)
(proc/'exe').symlink_to(dest/'bin/node')
(proc/'fd/8').symlink_to(dest/'running.lock')
(proc/'fd/9').symlink_to(data/'aork.sqlite')
(proc/'status').write_text('SigCgt:\t0000000000004000\n')
(proc/'cmdline').write_bytes(('\0'.join(args)+'\0').encode())
for thread in ['32100','32101']:
    directory = proc/'task'/thread
    directory.mkdir(parents=True)
    (directory/'children').write_text('')
meta = lock.stat()
device = f'{os.major(meta.st_dev):02x}:{os.minor(meta.st_dev):02x}:{meta.st_ino}'
locks = legacy._PROC/'locks'
locks.write_text(f'21: FLOCK ADVISORY WRITE 32100 {device} 0 EOF\n')
sent = []
def request(fd, signum):
    assert signum == signal.SIGTERM
    try:
        db.execute('BEGIN IMMEDIATE')
        raise AssertionError('missing writer reservation')
    except sqlite3.OperationalError as error:
        assert 'locked' in str(error)
    sent.append(int(signum))
os.pidfd_open = lambda pid: os.open(os.devnull, os.O_RDONLY)
signal.pidfd_send_signal = request
`;

test.each([
  ['verified idle installation', '', 'idle'],
  ['second thread owns a terminal', "(proc/'task/32101/children').write_text('32200 ')", 'active'],
  ['running bot', "db.execute('INSERT INTO plugin_bots__jobs VALUES (1)'); db.commit()", 'active'],
  ['active runtime', "db.execute('UPDATE plugin_runtime_hacp__operations SET record=?', (json.dumps({'state':'ready'}),)); db.commit()", 'active'],
  ['unknown Run', "db.execute('UPDATE plugin_sessions__runs SET record=?', (json.dumps({'state':'unknown'}),)); db.commit()", 'active'],
  ['blocked Claim', "db.execute('UPDATE plugin_workspace__claims SET record=?', (json.dumps({'state':'blocked'}),)); db.commit()", 'active'],
  ['queued Turn', "db.execute('UPDATE plugin_sessions__turns SET record=?', (json.dumps({'state':'queued'}),)); db.commit()", 'active'],
  ['write in flight', "db.execute('BEGIN IMMEDIATE')", 'active'],
  ['unknown state tables', "db.execute('DROP TABLE plugin_sessions__runs')", 'unsafe'],
  ['unknown authority', "db.execute('UPDATE plugin_state SET value=?', (json.dumps(authorities+['custom']),)); db.commit()", 'unsafe'],
  ['different state file', "(proc/'fd/9').unlink(); (proc/'fd/9').touch()", 'unsafe'],
  ['versioned installation', "(dest/'release.txt').touch()", 'unsafe'],
  ['existing control socket path', "(dest/'update.sock').touch()", 'unsafe'],
  ['different command', "(proc/'cmdline').write_bytes(b'bin/node')", 'unsafe'],
  ['no graceful handler', "(proc/'status').write_text('SigCgt: 0')", 'unsafe'],
  ['different instance', "(proc/'fd/8').unlink(); (proc/'fd/8').touch()", 'unsafe'],
  ['ambiguous ownership', 'locks.write_text(locks.read_text()*2)', 'unsafe'],
  ['lost lock after pidfd_open', "os.pidfd_open = lambda pid: (locks.write_text(''),os.open(os.devnull,os.O_RDONLY))[1]", 'unsafe'],
  ['kernel lacks pidfd support', 'del os.pidfd_open', 'unsafe'],
])('legacy SSH shutdown checks %s', (_name, setup, expected) => {
  const code = simulated + setup + '\nprint(json.dumps([legacy.stop_legacy(dest), sent]))\ndb.close()\n';
  const result = execFileSync('python3', ['-B', '-c', code], { encoding: 'utf8' });
  expect(JSON.parse(result)).toEqual([expected, expected === 'idle' ? [15] : []]);
});

test.skipIf(process.platform !== 'linux')('pidfd targets only the isolated lock owner on Linux', () => {
  // An isolated Python child emulates the original launcher without starting
  // any Host, SSH server or network listener. EOF releases it even on failure.
  const code = fixture + String.raw`
import shutil, subprocess
shutil.copy2(sys.executable, dest/'bin/node')
main = dest/'dist/server/main.mjs'
main.parent.mkdir(parents=True)
main.write_text("""
import fcntl, os, signal, sqlite3, sys
os.dup2(os.open('running.lock', os.O_RDWR), 8)
fcntl.flock(8, fcntl.LOCK_EX)
lock = open('data/host.lock', 'a')
fcntl.flock(lock, fcntl.LOCK_EX)
db = sqlite3.connect('data/aork.sqlite')
def stop(*args):
    print('graceful')
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
print('ready', flush=True)
sys.stdin.readline()
""")
with subprocess.Popen(args, cwd=dest, env=dict(os.environ, PYTHONHOME=sys.base_prefix),
                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as child:
    try:
        assert child.stdout.readline().strip() == 'ready'
        assert legacy.stop_legacy(dest) == 'idle'
        assert child.wait(timeout=3) == 0
        print(child.stdout.read().strip())
    finally:
        child.stdin.close()
db.close()
`;
  expect(execFileSync('python3', ['-B', '-c', code], { encoding: 'utf8', timeout: 5000 }).trim()).toBe('graceful');
});
