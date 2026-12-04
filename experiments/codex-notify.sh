#!/bin/sh
# Codex legacy `notify` hook: Codex calls this with one JSON arg on agent-turn-complete.
# We append it as one line to an events file -> watched by Claude Code's Monitor tool.
EV="${CODEX_TMUX_EVENTS:-$HOME/.codex-gateway/tmux-events.jsonl}"
mkdir -p "$(dirname "$EV")"
printf '%s\n' "$1" | tr -d '\n' >> "$EV"; printf '\n' >> "$EV"
