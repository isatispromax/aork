#!/bin/sh
# Regenerate the checked-in native icons on macOS with librsvg and iconutil.
set -eu
desktop=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
source="$desktop/../web/public/assets/aork-mark.svg"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
setdir="$tmp/Aork.iconset"
mkdir -p "$setdir" "$desktop/build"

# The macOS icon grid leaves a margin around the tile.
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    px=$((size * scale))
    margin=$((px / 10))
    side=$((px - 2 * margin))
    suffix=""
    if [ "$scale" -eq 2 ]; then suffix="@2x"; fi
    rsvg-convert -w "$side" -h "$side" --page-width "$px" --page-height "$px" \
      --left "$margin" --top "$margin" -o "$setdir/icon_${size}x${size}${suffix}.png" "$source"
  done
done
iconutil -c icns "$setdir" -o "$desktop/build/icon.icns"
cp "$setdir/icon_512x512@2x.png" "$desktop/resources/icon.png"

# Electron tints the alpha mask to match the system menu bar.
printf '%s\n' '#plate { display: none; } #monogram path { fill: black; }' > "$tmp/tray.css"
for size in 22 44; do
  name=tray.png
  if [ "$size" -eq 44 ]; then name=tray@2x.png; fi
  rsvg-convert -w "$size" -h "$size" -s "$tmp/tray.css" -o "$desktop/resources/$name" "$source"
done
