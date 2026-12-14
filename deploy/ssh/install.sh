#!/bin/sh
# Run in a private staging directory with the per-port deployment lock (fd 9).
# Build and validate the entire payload before making it the installed version.
set -eu
umask 077
fail() { echo "AORK_ERROR $1"; exit 1; }

start_service() {
    echo 'AORK_STAGE start'
    cd "$dest"
    if flock -n running.lock sh -c ': >startup.log; : >host.log'; then
        # A user manager without linger can die at SSH logout. Never alter login
        # policy. Fall back to the same detached launcher with no inherited pipes.
        if [ "$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null || :)" != yes ] ||
           ! systemd-run --user --quiet --collect --unit="aork-$port" /bin/sh "$dest/start.sh" >/dev/null 2>&1; then
            nohup sh "$dest/start.sh" 9>&- </dev/null >/dev/null 2>&1 &
        fi
    fi
    attempts=60
    until grep -q '"event":"host.listening"' startup.log; do
        [ "$attempts" -gt 0 ] || fail start
        if grep -q '"event":"host.failed"' host.log 2>/dev/null && flock -n running.lock true; then fail start; fi
        sleep 0.5
        attempts=$((attempts-1))
    done
}

if [ "$1" = --start ]; then
    dest=$2 port=$3
    start_service
    exit 0
fi
ip=$1 port=$2 client=$3 dest=$4 arch=$5
origin=https://$ip:$port

prepare_runtime() {
    version=24.22.3
    gyp=lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js
    prefix=$(dirname "$(dirname "$(command -v node || :)")")
    if [ "$(node --version 2>/dev/null || :)" != "v$version" ] ||
       [ ! -f "$prefix/include/node/node.h" ] || [ ! -f "$prefix/$gyp" ]; then
        command -v curl >/dev/null || return 1
        archive=node-v$version-linux-$arch.tar.gz
        url=https://nodejs.org/dist/v$version
        curl -q --proto '=https' -fsSL --max-time 180 -o "$archive" "$url/$archive" || return 1
        curl -q --proto '=https' -fsSL --max-time 30 -o checksums "$url/SHASUMS256.txt" || return 1
        awk -v file="$archive" '$2 == file { print $1 "  " file }' checksums | sha256sum -c - || return 1
        prefix=$PWD/runtime
        mkdir runtime && tar -xzf "$archive" -C runtime --strip-components=1 || return 1
    fi
    PATH="$prefix/bin:$PATH"
    export PATH
    mkdir payload/bin && cp "$prefix/bin/node" payload/bin/node &&
        [ "$(payload/bin/node --version)" = "v$version" ]
}

# All dependencies, including nan headers, come from the same package as the
# Host. Use the exact runtime's own headers and node-gyp, without npm install.
build_native() {
    for addon in better-sqlite3 fs-ext; do
        (cd "payload/node_modules/$addon" &&
            node "$prefix/$gyp" rebuild --release --nodedir="$prefix") || return 1
    done
    (cd payload && bin/node -e 'require("fs-ext"); new (require("better-sqlite3"))(":memory:").close()')
}

write_launcher() {
    cat > payload/start.sh <<'START'
#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
exec 8>>running.lock
flock -n 8 || exit 1
origin=$(cat origin)
endpoint=${origin#https://}
export AORK_SSH_UPDATE=1
export PATH="$PWD/bin:$PATH"
exec bin/node dist/server/main.mjs serve --data-dir data --distribution-dir dist \
    --host "${endpoint%:*}" --port "${endpoint##*:}" --public-origin "$origin" \
    --tls-key key.pem --tls-cert cert.pem </dev/null >startup.log 2>host.log
START
}

# When the exact Node runtime and native dependency versions are still valid,
# reuse them in place. Most updates need no network access or compilation.
can_reuse_runtime() {
    (cd "$dest" && bin/node -e '
        const old = require("./dist/compatibility.json");
        const next = require(process.argv[1]);
        if (process.versions.node !== next.node || process.versions.modules !== next.nodeAbi ||
            ["better-sqlite3", "fs-ext"].some(name => old.dependencies[name] !== next.dependencies[name] ||
                require("./node_modules/" + name + "/package.json").version !== next.dependencies[name])) process.exit(1);
        for (const name of ["nan", "bindings", "file-uri-to-path"]) {
            const path = "/node_modules/" + name + "/package.json";
            if (require("." + path).version !== require(require("node:path").resolve(process.argv[1], "../..") + path).version) process.exit(1);
        }
        require("fs-ext"); new (require("better-sqlite3"))(":memory:").close();
    ' "$1/dist/compatibility.json")
}

if [ "${6-}" = update ]; then
    work=$PWD
    trap 'rm -rf -- "$work"' EXIT
    trap 'exit 1' HUP INT TERM
    echo 'AORK_STAGE runtime'
    if ! can_reuse_runtime "$work/payload" >/dev/null 2>&1; then
        prepare_runtime >/dev/null 2>&1 || fail runtime
        echo 'AORK_STAGE native'
        build_native >/dev/null 2>&1 || fail native
    fi
    write_launcher
    # The worker owns staging cleanup from here. Keep the port lock across exec.
    trap '' HUP
    trap - EXIT
    exec python3 -I -B payload/update.py "$dest" "$origin" "$client" "$7" "$8"
fi

if [ -e "$dest" ] || [ -L "$dest" ]; then
    [ ! -e "$dest/.update-pending" ] || fail recovery
    # Retry only. Never replace a different installation, rotate a key, or
    # stop a Host that could still own active workspace claims.
    [ ! -L "$dest" ] && [ -f "$dest/origin" ] &&
        [ "$(cat "$dest/origin")" = "$origin" ] && [ -f "$dest/start.sh" ] || fail conflict
else
    for tool in python3 make g++ openssl; do
        command -v "$tool" >/dev/null || fail tools
    done
    # Binding the requested IP also rejects remote NAT addresses. Never widen
    # the listener to 0.0.0.0 to make an unreachable address work.
    python3 - "$ip" "$port" <<'PY' || { case $? in 2) fail port ;; *) fail address ;; esac; }
import errno, socket, sys
with socket.socket() as sock:
    try:
        sock.bind((sys.argv[1], int(sys.argv[2])))
    except OSError as exc:
        sys.exit(2 if exc.errno == errno.EADDRINUSE else 1)
PY
    echo 'AORK_STAGE runtime'
    prepare_runtime >/dev/null 2>&1 || fail runtime
    echo 'AORK_STAGE native'
    build_native >/dev/null 2>&1 || fail native
    openssl req -new -x509 -newkey rsa:2048 -nodes -days 365 -sha256 \
        -subj '/CN=Aork Host' -addext "subjectAltName=IP:$ip" \
        -addext 'basicConstraints=critical,CA:FALSE' -addext 'extendedKeyUsage=serverAuth' \
        -keyout payload/key.pem -out payload/cert.pem >/dev/null 2>&1 || fail tools
    echo "$origin" > payload/origin
    write_launcher
    rm -f payload/update.py payload/legacy_stop.py
    mv -T payload "$dest" || fail conflict
fi

start_service
echo 'AORK_STAGE authorize'
bin/node grant.mjs "$origin" cert.pem startup.log "$client" || fail authorize
