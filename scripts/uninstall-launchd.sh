#!/usr/bin/env bash
# Stop and remove the telegram-mcp launchd agent.
set -euo pipefail
LABEL="${1:-app.telegram-mcp.daemon}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
echo "Removed $LABEL."
