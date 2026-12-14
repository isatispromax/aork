"""Install a verified SSH payload. The per-port lock (fd 9) survives the SSH handoff."""
import fcntl
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

# Only these Host-owned files may change as part of opening the database. Workspace
# directories, plugins, credentials, the host.lock inode and TLS files stay in place.
STATE = ('aork.sqlite', 'aork.sqlite-wal', 'aork.sqlite-shm', 'plugin-enable-on-restart.json')


class Refused(Exception):
    pass


def report(line):
    # SSH can disappear at any point. Once stopped, finish the switch or rollback.
    try:
        os.write(1, (line + '\n').encode())
    except OSError:
        pass


def try_lock(file):
    try:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def request_stop(root, legacy):
    if legacy:
        from legacy_stop import stop_legacy
        return stop_legacy(root)
    with socket.socket(socket.AF_UNIX) as control:
        control.settimeout(15)
        # Relative path also works with very long SSH home directories.
        control.connect('./update.sock')
        control.sendall(b'stop\n')
        with control.makefile('rb') as reply:
            result = reply.readline(16)
        return {b'idle\n': 'idle', b'active\n': 'active'}.get(result, 'unsafe')


@contextmanager
def stopped(root, legacy=False):
    """Never move files until both the launcher and the data owner have released their locks."""
    with (root / 'running.lock').open('a') as launcher:
        if not try_lock(launcher):
            result = request_stop(root, legacy)
            if result != 'idle':
                raise Refused(result)
            deadline = time.monotonic() + 30
            while not try_lock(launcher):
                if time.monotonic() >= deadline:
                    raise Refused('unsafe')
                time.sleep(.1)
        with (root / 'data/host.lock').open('a') as data:
            if not try_lock(data):
                raise Refused('busy')
            yield


def grant(stage, origin, kind):
    result = subprocess.run(['bin/node', str(stage / 'probe.mjs'), origin, 'cert.pem', 'startup.log', kind],
                            check=True, timeout=20, stdout=subprocess.PIPE, text=True)
    return result.stdout.strip()


def start(root, stage, origin, pin):
    # Use the verified launch logic and TLS probe even when restoring a legacy Host.
    report('AORK_STAGE start')
    subprocess.run(['/bin/sh', str(stage / 'install.sh'), '--start', str(root), root.name],
                   check=True, stdout=subprocess.DEVNULL, timeout=45)
    report('AORK_STAGE verify')
    if grant(stage, origin, 'probe') != 'AORK_UPDATED ' + pin:
        raise Refused('certificate')
    with (root / 'running.lock').open('a') as lock:
        if try_lock(lock):
            raise Refused('start')


def install(root, stage, origin, client, expected, pin):
    backup = root / '.update-pending'
    data = root / 'data'
    packages = ['dist', 'grant.mjs', 'start.sh', 'release.txt']
    if (stage / 'bin').is_dir():
        packages.extend(['bin', 'node_modules'])
    if (not data.is_dir() or not (data / 'aork.sqlite').is_file() or
            any((root / name).is_symlink() for name in packages + ['data', 'running.lock', 'data/host.lock']) or
            any((data / name).is_symlink() for name in STATE)):
        raise Refused('conflict')
    if backup.exists() or backup.is_symlink():
        raise Refused('recovery')
    shutil.copyfile(stage / 'grant.mjs', stage / 'probe.mjs')
    report('AORK_STAGE stop')
    moved = []
    offline = False
    switched = False
    try:
        with stopped(root, expected == 'legacy'):
            offline = True
            try:
                report('AORK_STAGE backup')
                backup.mkdir(mode=0o700)
                for name in STATE:
                    if (data / name).exists():
                        shutil.copy2(data / name, backup / name)
                report('AORK_STAGE switch')
                for name in packages:
                    if (root / name).exists():
                        (root / name).rename(backup / name)
                    moved.append(name)
                    (stage / name).rename(root / name)
                switched = True
            except OSError as error:
                raise Refused('backup') from error
        start(root, stage, origin, pin)
    except Exception as error:
        # A refusal before taking the Host offline must not touch the live installation.
        if not offline:
            raise
        report('AORK_STAGE rollback')
        try:
            if not moved and backup.exists():
                # Free up disk space if we only made a partial snapshot.
                shutil.rmtree(backup)
            with stopped(root):
                if switched and (root / 'host.log').is_file() and not (root / 'host.log').is_symlink():
                    (root / 'host.log').replace(root / 'update-failed.log')
                for name in reversed(moved):
                    if (root / name).exists():
                        (root / name).rename(stage / name)
                    if (backup / name).exists():
                        (backup / name).rename(root / name)
                if switched:
                    for name in STATE:
                        if (backup / name).exists():
                            (backup / name).replace(data / name)
                        elif (data / name).exists():
                            (data / name).unlink()
            start(root, stage, origin, pin)
            if backup.exists():
                backup.rename(stage / 'discard')
        except Exception as failed:
            # Leave any surviving original files for manual recovery. Never
            # start another writer or restore a database under a live process.
            raise Refused('recovery') from failed
        raise Refused('rollback' if moved else 'backup') from error
    # Commit with a single rename. Only the disposable staging tree is then
    # removed, so a failed cleanup cannot leave a false recovery marker.
    try:
        backup.rename(stage / 'discard')
    except OSError as error:
        raise Refused('recovery') from error
    if client == 'mobile':
        report('AORK_UPDATED ' + pin)
        return
    # The committed Host can now accept writes. Never roll it back if only the
    # client's fresh session failed (e.g. the administrator session limit).
    report('AORK_STAGE authorize')
    try:
        ready = grant(stage, origin, 'desktop')
    except (OSError, subprocess.SubprocessError) as error:
        raise Refused('updated_auth') from error
    if not re.fullmatch(r'AORK_READY [\w-]{1,4096} v1\.[\w-]{1,1999}\.[\w-]{43}', ready, re.ASCII):
        raise Refused('updated_auth')
    report(ready)


def main():
    stage = Path(__file__).resolve().parent
    work = stage.parent
    root = Path(sys.argv[1]).resolve()
    # Do not let a direct invocation use arbitrary directories as scratch.
    if (stage.name != 'payload' or work.parent != root.parent or
            not work.name.startswith('.deploy-' + root.name + '.') or not root.name.isdigit()):
        raise Refused('conflict')
    sys.path.insert(0, str(stage))
    os.chdir(root)
    try:
        install(root, stage, *sys.argv[2:])
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == '__main__':
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    # Caught handlers reset on exec. A new Host must still receive SIGTERM.
    signal.signal(signal.SIGTERM, lambda *_: None)
    signal.signal(signal.SIGINT, lambda *_: None)
    try:
        main()
    except Refused as refusal:
        report('AORK_ERROR ' + str(refusal))
        sys.exit(1)
    except Exception:
        report('AORK_ERROR unsafe')
        sys.exit(1)
