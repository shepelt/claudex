#!/bin/bash
# Install claude-codex: links the codex-gateway skill into Claude Code and `claudecodex` onto PATH.
# No dependencies beyond node, codex (ChatGPT login) and optionally tmux. Re-run safely; edits in the repo apply immediately.
# usage: ./install.sh [--uninstall]
set -euo pipefail
REPO="$(cd "$(dirname "$0")" && pwd)"
SKILL_SRC="$REPO/skill/codex-gateway"
SKILL_DST="$HOME/.claude/skills/codex-gateway"
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
BIN="$BIN_DIR/claudecodex"

if [ "${1:-}" = "--uninstall" ]; then
  [ -L "$SKILL_DST" ] && rm "$SKILL_DST" && echo "removed $SKILL_DST"
  [ -L "$BIN" ] && rm "$BIN" && echo "removed $BIN"
  exit 0
fi

ok() { printf '  ok   %s\n' "$*"; }; warn() { printf '  WARN %s\n' "$*"; }
echo "checking prerequisites"
command -v node >/dev/null && ok "node $(node --version)" || { echo "node is required" >&2; exit 1; }
if command -v codex >/dev/null; then
  ok "$(codex --version)"
  codex login status 2>&1 | grep -q ChatGPT && ok "codex: logged in with ChatGPT" || warn "codex not logged in with ChatGPT: run 'codex login'"
else echo "codex CLI is required (brew install codex  or  npm i -g @openai/codex)" >&2; exit 1; fi
command -v tmux >/dev/null && ok "$(tmux -V)" || warn "tmux not found (only needed for --tmux / Method A)"
command -v claude >/dev/null && ok "claude $(command claude --version 2>/dev/null | head -1)" || warn "claude CLI not found"

echo "installing"
mkdir -p "$(dirname "$SKILL_DST")" "$BIN_DIR"
if [ -e "$SKILL_DST" ] && [ ! -L "$SKILL_DST" ]; then
  mv "$SKILL_DST" "$SKILL_DST.bak.$(date +%s)" && warn "existing skill dir moved to $SKILL_DST.bak.*"
fi
ln -sfn "$SKILL_SRC" "$SKILL_DST" && ok "skill   $SKILL_DST -> $SKILL_SRC"
chmod +x "$SKILL_SRC"/scripts/*
ln -sf "$SKILL_SRC/scripts/start-gateway.sh" "$BIN" && ok "command $BIN"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) warn "$BIN_DIR is not on PATH";; esac
echo "done. Start a relay gateway with: claudecodex [--tmux]"
