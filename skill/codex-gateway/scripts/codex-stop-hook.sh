#!/bin/sh
# Codex Stop hook: Codex passes the hook payload JSON on stdin when a turn ends.
# Append it as a single line to the events file (watched by Claude Code's Monitor).
EV="$HOME/.codex-gateway/tmux-events.jsonl"
mkdir -p "$(dirname "$EV")"
node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s))))' >> "$EV"
echo '{}'
