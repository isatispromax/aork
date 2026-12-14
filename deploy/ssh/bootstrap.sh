#!/bin/sh
# Invoked with sh -c by either shell. Only the verified bundle arrives on stdin.
set -eu
umask 077
exec 2>/dev/null
fail() { echo "AORK_ERROR $1"; exit 1; }

echo 'AORK_STAGE check'
[ "$(id -u)" != 0 ] || fail root
[ "$(uname -s)" = Linux ] || fail platform
case $(uname -m) in
    x86_64) arch=x64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) fail platform ;;
esac
getconf GNU_LIBC_VERSION >/dev/null || fail platform
for tool in flock tar gzip sha256sum awk mktemp; do
    command -v "$tool" >/dev/null || fail tools
done
case "$#:${4-}" in
    3:) action=deploy ;;
    5:check) action=check ;;
    6:update) action=update ;;
    *) fail address ;;
esac
case "$1" in ''|*[!0-9.]*) fail address ;; esac
echo "$1" | awk -F '[.]' '
    NF != 4 || $1 < 1 || $1 == 127 || $1 >= 224 {exit 1}
    {for (i=1; i<=4; i++) if ($i == "" || $i > 255 || $i ~ /^0[0-9]/) exit 1}
' || fail address
case "$2" in ''|0*|*[!0-9]*) fail port ;; esac
[ "$2" -ge 1024 ] && [ "$2" -le 65535 ] || fail port
case "$3" in mobile|desktop) ;; *) fail authorize ;; esac

case "$HOME" in /*) ;; *) fail conflict ;; esac
base="$HOME/.local/share/aork"
dest="$base/$2"
if [ "$action" != deploy ] && [ ! -d "$dest" ]; then fail missing; fi
mkdir -p "$base" || fail conflict
exec 9>>"$base/.$2.lock"
flock -n 9 || fail busy
release='AORK_RELEASE'
if [ "$action" != deploy ]; then
    echo 'AORK_STAGE inspect'
    command -v python3 >/dev/null || fail tools
    # Validate the selected installation again under the lock on update. This
    # check uses only SSH and the on-disk manifest, including for a stopped Host.
    python3 -I - "$dest" "https://$1:$2" "$release" "$action" "$5" "${6-}" <<'PY' || exit 1
import base64, hashlib, re, ssl, sys
from pathlib import Path
dest, origin, release, action, expected, pin = sys.argv[1:]
root = Path(dest)
def fail(reason):
    print('AORK_ERROR', reason)
    sys.exit(1)
def parse(text):
    if not re.fullmatch(r'[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}\+[a-f0-9]{12} [0-9]{13}\n?', text):
        fail('conflict')
    tag, stamp = text.split()
    return tag, (*map(int, tag.split('+')[0].split('.')), int(stamp))
try:
    if root.is_symlink() or any((root / p).is_symlink() for p in
            ['origin', 'cert.pem', 'key.pem', 'start.sh', 'release.txt', 'data', 'running.lock']):
        fail('conflict')
    if (root / '.update-pending').exists() or (root / '.update-pending').is_symlink():
        fail('recovery')
    if (root / 'origin').read_text().strip() != origin or not (root / 'start.sh').is_file():
        fail('conflict')
    if action == 'check':
        pin = expected
    try:
        cert = ssl.PEM_cert_to_DER_cert((root / 'cert.pem').read_text())
    except (OSError, ValueError):
        fail('certificate')
    if base64.urlsafe_b64encode(hashlib.sha256(cert).digest()).decode().rstrip('=') != pin:
        fail('certificate')
    local, order = parse(release)
    remote, state = 'legacy', 'available'
    manifest = root / 'release.txt'
    if manifest.exists():
        remote, installed = parse(manifest.read_text())
        if remote == local:
            state = 'same'
        elif installed >= order:
            state = 'newer'
    if action == 'check':
        print('AORK_VERSION', remote, local, state)
    elif remote != expected or state == 'same':
        fail('stale')
    elif state == 'newer':
        fail('newer')
    else:
        try:
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(str(root / 'cert.pem'), str(root / 'key.pem'), password=b'')
        except (OSError, ValueError):
            fail('certificate')
except (OSError, ValueError):
    fail('conflict')
PY
    [ "$action" != check ] || exit 0
fi
work=$(mktemp -d "$base/.deploy-$2.XXXXXXXX") || fail archive
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
cd "$work"
echo 'AORK_STAGE upload'
cat > bundle.tar.gz || fail archive
echo 'AORK_BUNDLE_HASH  bundle.tar.gz' | sha256sum -c - >/dev/null || fail archive
mkdir payload
tar -xzf bundle.tar.gz -C payload || fail archive
[ -f payload/install.sh ] && [ -f payload/grant.mjs ] || fail archive
[ "$(cat payload/release.txt)" = "$release" ] || fail archive
if [ "$action" = update ]; then
    # Transfer cleanup and fd 9 to the updater. Losing SSH after the switch
    # begins must not interrupt recovery or delete its staged files.
    trap - EXIT
    exec sh payload/install.sh "$1" "$2" "$3" "$dest" "$arch" update "$5" "$6" </dev/null
fi
sh payload/install.sh "$1" "$2" "$3" "$dest" "$arch" </dev/null
