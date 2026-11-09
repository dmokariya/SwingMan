#!/usr/bin/env bash
# Install the long-only paper variant with its own data directory and port.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"
NODE_DIR="$(dirname "$NODE_BIN")"
NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
DEST="$HOME/Library/LaunchAgents/com.swingman.longonly.plist"

if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "warning: Node 22+ is required; found $("$NODE_BIN" -v)" >&2
fi

mkdir -p "$(dirname "$DEST")" "$ROOT/logs" "$ROOT/data/long-only"
sed \
  -e "s|__ROOT__|$ROOT|g" \
  -e "s|__NODE__|$NODE_BIN|g" \
  -e "s|__NODE_DIR__|$NODE_DIR|g" \
  "$ROOT/launchd/com.swingman.longonly.plist" > "$DEST"

launchctl bootout "gui/$(id -u)/com.swingman.longonly" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$DEST"
# RunAtLoad is false so this manual variant does not fight PowerStation at boot;
# start it explicitly now.
launchctl kickstart "gui/$(id -u)/com.swingman.longonly" 2>/dev/null || true
echo "Installed $DEST"
echo "Long-only variant: http://127.0.0.1:8081 (data: $ROOT/data/long-only)"
