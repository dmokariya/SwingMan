#!/usr/bin/env bash
# Install the SwingMan launchd agent with this checkout's paths and node binary.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"
NODE_DIR="$(dirname "$NODE_BIN")"
NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
DEST="$HOME/Library/LaunchAgents/com.swingman.server.plist"

if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "warning: Node 22+ is required; found $("$NODE_BIN" -v)" >&2
fi

mkdir -p "$(dirname "$DEST")" "$ROOT/logs"
sed \
  -e "s|__ROOT__|$ROOT|g" \
  -e "s|__NODE__|$NODE_BIN|g" \
  -e "s|__NODE_DIR__|$NODE_DIR|g" \
  "$ROOT/launchd/com.swingman.server.plist" > "$DEST"

launchctl bootout "gui/$(id -u)/com.swingman.server" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$DEST"
echo "Installed $DEST"
# RunAtLoad is false: PowerStation owns on/off and kickstarts the job when its
# dashboard says SwingMan should be on.
echo "Start SwingMan from PowerStation (http://127.0.0.1:1111), not launchctl."
