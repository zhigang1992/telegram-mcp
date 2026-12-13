#!/usr/bin/env bash
# Install telegram-mcp as a per-user launchd agent (macOS): starts at login,
# restarts after a crash, logs under $TELEGRAM_MCP_HOME/logs.
#
# Usage:
#   scripts/install-launchd.sh [--bin /path/to/telegram-mcp | --bin /path/to/src/main.ts]
#                              [--config /path/to/config.json] [--label NAME] [--print]
#
#   --print   only print the plist, do not install or load it.
set -euo pipefail

LABEL="app.telegram-mcp.daemon"
HOME_DIR="${TELEGRAM_MCP_HOME:-$HOME/.telegram-mcp}"
CONFIG=""
BIN=""
PRINT_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bin) BIN="$2"; shift 2 ;;
    --config) CONFIG="$2"; shift 2 ;;
    --label) LABEL="$2"; shift 2 ;;
    --print) PRINT_ONLY=1; shift ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 64 ;;
  esac
done

CONFIG="${CONFIG:-$HOME_DIR/config.json}"
if [[ -z "$BIN" ]]; then
  BIN="$(command -v telegram-mcp || true)"
fi
if [[ -z "$BIN" ]]; then
  echo "telegram-mcp not found on PATH; pass --bin /absolute/path/to/telegram-mcp (or src/main.ts)" >&2
  exit 1
fi
BIN="$(cd "$(dirname "$BIN")" && pwd)/$(basename "$BIN")"

xml_escape() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

PROGRAM_ARGS=()
if [[ "$BIN" == *.ts ]]; then
  BUN="$(command -v bun || true)"
  [[ -n "$BUN" ]] || { echo "bun not found on PATH (needed to run $BIN)" >&2; exit 1; }
  PROGRAM_ARGS+=("$BUN" "$BIN")
else
  PROGRAM_ARGS+=("$BIN")
fi
PROGRAM_ARGS+=("daemon" "--config" "$CONFIG")

ARGS_XML=""
for a in "${PROGRAM_ARGS[@]}"; do
  ARGS_XML+="    <string>$(printf '%s' "$a" | xml_escape)</string>"$'\n'
done

LOG_DIR="$HOME_DIR/logs"
PLIST_CONTENT="<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
$ARGS_XML  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TELEGRAM_MCP_HOME</key>
    <string>$(printf '%s' "$HOME_DIR" | xml_escape)</string>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>$(printf '%s' "$HOME_DIR" | xml_escape)</string>
  <key>RunAtLoad</key>
  <true/>
  <!-- Restart whenever it exits with a non-zero status (crash, session locked, network failure at start). -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>15</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <!-- The daemon writes its own log to logs/daemon.log; this file only catches crashes and library output. -->
  <key>StandardOutPath</key>
  <string>$(printf '%s' "$LOG_DIR/launchd.log" | xml_escape)</string>
  <key>StandardErrorPath</key>
  <string>$(printf '%s' "$LOG_DIR/launchd.log" | xml_escape)</string>
</dict>
</plist>"

if [[ "$PRINT_ONLY" == 1 ]]; then
  printf '%s\n' "$PLIST_CONTENT"
  exit 0
fi

[[ -f "$CONFIG" ]] || { echo "config file $CONFIG does not exist; create it first (see README)" >&2; exit 1; }

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
printf '%s\n' "$PLIST_CONTENT" > "$PLIST"
plutil -lint "$PLIST" >/dev/null

DOMAIN="gui/$(id -u)"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
launchctl enable "$DOMAIN/$LABEL"
echo "Installed $PLIST and started $LABEL."
echo "Logs: $LOG_DIR/daemon.log (daemon), $LOG_DIR/launchd.log (crashes)"
echo "Status: launchctl print $DOMAIN/$LABEL | head -20"
