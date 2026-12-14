"""One-time upgrade of a pre-update.sock SSH Host, under its deployment lock.

The old Host has no maintenance RPC. Only its original launcher, known state
tables and an unambiguous kernel lock owner qualify for automatic shutdown.
"""
import json
import os
import signal
import sqlite3
import time
from contextlib import closing
from pathlib import Path


_PROC = Path('/proc')


def _lock_owner(lock: Path) -> int:
    # host.lock is flocked by the Host itself. The launcher used a separate
    # short-lived flock command for running.lock, so its owner PID is unsuitable.
    info = lock.stat()
    target = (os.major(info.st_dev), os.minor(info.st_dev), info.st_ino)
    owners = []
    with (_PROC / 'locks').open() as locks:
        for line in locks:
            parts = line.split()
            if parts[1:4] != ['FLOCK', 'ADVISORY', 'WRITE']:
                continue
            major, minor, inode = parts[5].split(':')
            if (int(major, 16), int(minor, 16), int(inode)) == target:
                owners.append(int(parts[4]))
    if len(owners) != 1 or owners[0] <= 1 or owners[0] == os.getpid():
        raise ValueError('unverified lock owner')
    return owners[0]


def _matches(proc: Path, dest: Path) -> bool:
    if any(p.exists() or p.is_symlink() for p in (dest / 'release.txt', dest / 'update.sock')):
        return False
    origin = (dest / 'origin').read_text().strip()
    address, port = origin.removeprefix('https://').split(':')
    command = ['bin/node', 'dist/server/main.mjs', 'serve', '--data-dir', 'data',
               '--distribution-dir', 'dist', '--host', address, '--port', port,
               '--public-origin', origin, '--tls-key', 'key.pem', '--tls-cert', 'cert.pem']
    if (proc.stat().st_uid != os.getuid() or not (proc / 'cwd').samefile(dest)
            or not (proc / 'exe').samefile(dest / 'bin/node')
            or not (proc / 'fd/8').samefile(dest / 'running.lock')
            or (proc / 'cmdline').read_bytes() != ('\0'.join(command) + '\0').encode()):
        return False
    # Never infer idleness from a replacement database at the same path.
    if not any(item.samefile(dest / 'data/aork.sqlite') for item in (proc / 'fd').iterdir()):
        return False
    # Do not send SIGTERM until the startup handler is installed.
    for line in (proc / 'status').read_text().splitlines():
        if line.startswith('SigCgt:'):
            return bool(int(line.split()[1], 16) & (1 << (signal.SIGTERM - 1)))
    return False


def _busy(db: sqlite3.Connection) -> bool:
    row = db.execute("SELECT value FROM plugin_state WHERE plugin='@host/lifecycle' "
                     "AND key='authoritiesSeen'").fetchone()
    authorities = json.loads(row[0]) if row else None
    known = ['agent-profiles', 'cc-switch', 'providers-acp', 'runner-local',
             'runtime-acp', 'terminal', 'workspace']
    if not isinstance(authorities, list) or sorted(authorities) != known:
        raise ValueError('unknown lifecycle authority')
    # Only terminal states are allowed. Unknown states, blocked Claims and
    # queued work must be resolved by the original Host before switching.
    for table, allowed in (
        ('plugin_runtime_hacp__operations', ('stopped',)),
        ('plugin_workspace__claims', ('released',)),
        ('plugin_sessions__runs', ('stopped',)),
        ('plugin_sessions__turns', ('removed', 'completed', 'cancelled', 'failed',
                                    'delivery_unknown', 'interrupted')),
    ):
        params = ','.join('?' for _ in allowed)
        if db.execute(f"SELECT 1 FROM {table} WHERE coalesce(json_extract(record, '$.state'), '') "
                      f"NOT IN ({params}) LIMIT 1", allowed).fetchone():
            return True
    return bool(db.execute('SELECT 1 FROM plugin_bots__jobs WHERE active IS NOT 0 LIMIT 1').fetchone())


def stop_legacy(dest: Path) -> str:
    """Request graceful shutdown only. The caller must wait for actual lock release."""
    if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
        return 'unsafe'
    try:
        dest = dest.resolve(strict=True)
        data = dest / 'data'
        lock = data / 'host.lock'
        database = data / 'aork.sqlite'
        if data.is_symlink() or any(p.is_symlink() or not p.is_file() for p in
                                    (database, lock, dest / 'running.lock', dest / 'bin/node')):
            return 'unsafe'
        pid = _lock_owner(lock)
        proc = _PROC / str(pid)
        fd = os.pidfd_open(pid)
        try:
            if not _matches(proc, dest):
                return 'unsafe'
            # Hold a bounded writer reservation through the signal so the old
            # Host cannot commit new work between our check and the request.
            with closing(sqlite3.connect(database.as_uri() + '?mode=rw', uri=True, timeout=0)) as db:
                db.execute('PRAGMA trusted_schema = OFF')
                db.execute('BEGIN IMMEDIATE')
                deadline = time.monotonic() + 1
                db.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
                if _busy(db):
                    return 'active'
                if _lock_owner(lock) != pid or not _matches(proc, dest):
                    return 'unsafe'
                # Terminals and installers need not have an entry in SQLite.
                tasks = list((proc / 'task').iterdir())
                if proc / 'task' / str(pid) not in tasks:
                    return 'unsafe'
                if any((task / 'children').read_text().strip() for task in tasks):
                    return 'active'
                signal.pidfd_send_signal(fd, signal.SIGTERM)
                return 'idle'
        finally:
            os.close(fd)
    except sqlite3.OperationalError as error:
        return 'active' if 'locked' in str(error) or 'interrupted' in str(error) else 'unsafe'
    except (OSError, sqlite3.Error, TypeError, ValueError, IndexError):
        return 'unsafe'
