#!/bin/bash
# Method A: send a prompt to Codex TUI in tmux and block (no LLM) until the Stop hook fires.
# usage: tmux-ask.sh <tmux-session> "<prompt>"   -> prints last_assistant_message
S="$1"; P="$2"; EV="$HOME/.codex-gateway/tmux-events.jsonl"; touch "$EV"
n=$(wc -l < "$EV")
tmux send-keys -t "$S" -l "$P"; sleep 0.3; tmux send-keys -t "$S" Enter   # separate Enter: avoids paste-burst swallowing it
while [ "$(wc -l < "$EV")" -le "$n" ]; do sleep 0.1; done
tail -n +$((n+1)) "$EV" | head -1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).last_assistant_message))'
