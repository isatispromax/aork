#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)
version=$(cat "$root/.node-version")
major=${version%%.*}
script=$1
shift

matches() {
  [ -n "$1" ] && [ -x "$1" ] && [ "$("$1" --version 2>/dev/null)" = "v$version" ]
}

node=''
if [ -n "${AORK_NODE:-}" ]; then
  node=$(command -v "$AORK_NODE" || :)
  if ! matches "$node"; then
    printf 'AORK_NODE 必须指向 Node %s。\n' "$version" >&2
    exit 1
  fi
else
  for candidate in "$(command -v node || :)" \
    "${PNPM_HOME:-$HOME/Library/pnpm}/node" "$HOME/.local/share/pnpm/node" \
    "${NVM_DIR:-$HOME/.nvm}/versions/node/v$version/bin/node" \
    "${VOLTA_HOME:-$HOME/.volta}/tools/image/node/$version/bin/node" \
    "${MISE_DATA_DIR:-$HOME/.local/share/mise}/installs/node/$version/bin/node" \
    "${ASDF_DATA_DIR:-$HOME/.asdf}/installs/nodejs/$version/bin/node" \
    "${FNM_DIR:-$HOME/.local/share/fnm}/node-versions/v$version/installation/bin/node" \
    "/opt/homebrew/opt/node@$major/bin/node" "/usr/local/opt/node@$major/bin/node"; do
    if matches "$candidate"; then node=$candidate; break; fi
  done
  if [ -z "$node" ]; then
    printf '找不到 Node %s。请先安装该版本，或通过 AORK_NODE 指定已安装的可执行文件。\n' "$version" >&2
    exit 1
  fi
fi

export PATH="$(dirname "$node"):$PATH"
cd "$root"
exec "$node" "$root/$script" "$@"
