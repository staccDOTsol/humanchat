#!/usr/bin/env bash
# Copy the humanchat web UI into the Android app assets.
# Reads from the sibling web app only; never modifies it.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${1:-$ROOT/../../humanchat/public}"
DEST="$ROOT/app/src/main/assets/public"
if [ ! -f "$SRC/index.html" ] || [ ! -f "$SRC/app.js" ] || [ ! -f "$SRC/style.css" ]; then
  echo "Web UI not found at $SRC" >&2
  exit 1
fi
mkdir -p "$DEST"
for f in index.html app.js style.css favicon.svg downloads.html downloads.js; do
  if [ -f "$SRC/$f" ]; then cp "$SRC/$f" "$DEST/$f"; fi
done
echo "Synced web UI assets from $SRC"
