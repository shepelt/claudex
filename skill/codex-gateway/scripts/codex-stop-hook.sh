#!/bin/sh
# Codex Stop hook: Codex passes the hook payload JSON on stdin when a turn ends.
# Append it as a single line to the events file (watched by Claude Code's Monitor).
EV="$HOME/.codex-gateway/tmux-events.jsonl"
mkdir -p "$(dirname "$EV")"
python3 -c 'import sys,json; d=json.load(sys.stdin); print(json.dumps(d))' >> "$EV"
echo '{}'
