#!/bin/sh
# Copies the browser module into a game: tools/sync.sh ../call-of-hangul  ->  ../call-of-hangul/vendor/versus-kit.js
# The game loads it with <script src="vendor/versus-kit.js"></script> and lists it in its service worker's files.
set -e
[ -d "$1" ] || { echo "usage: $0 <game folder>" >&2; exit 1; }
here=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$1/vendor"
cp "$here/client/versus-kit.js" "$1/vendor/versus-kit.js"
echo "copied versus-kit.js ($(git -C "$here" rev-parse --short HEAD 2>/dev/null || echo unknown)) to $1/vendor/versus-kit.js"
