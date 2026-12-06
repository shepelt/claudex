# claudex

A Claude Code session in front of OpenAI Codex.

- **You talk to Codex through Claude Code**, in the terminal or from your phone/browser via `/remote-control`. A small Haiku session relays every
  message to one persistent Codex thread and shows Codex's answer unchanged, including images Codex points to.
- **Other Claude sessions can use Codex too.** They message the claudex session, or call the bridge directly, and they are woken up when Codex finishes.
  There's no polling, and waiting costs no tokens.
- **Your subscriptions:** Codex runs on your ChatGPT login (no OpenAI API key); the relay runs on your Claude subscription. It uses only public Claude Code features and never touches your credentials.

```
you (terminal / phone) ─┐                                         ┌─ thread human@codex-gateway
Claude A (any session) ─┼─▶ claudex (Haiku relay) ─▶ bridge ─▶ codex app-server ─┼─ thread claudeA@codex-gateway
Claude B (skill, direct)┘                    ▲            │                       └─ thread claudeB
                                             └── events ◀─┘  (completion wakes whoever is waiting)
```

If all you need is "my Claude session asks Codex for a review or second opinion", OpenAI's own
[codex-plugin-cc](https://github.com/openai/codex-plugin-cc) may be enough. claudex adds a Codex proxy session you can reach remotely,
one shared bridge for many sessions, and push wake-up.

## Install

Requires Node ≥ 18, [Codex CLI](https://github.com/openai/codex) logged in with ChatGPT (`codex login`), and Claude Code. macOS or Linux.

```bash
npm install -g github:shepelt/claudex      # or from a clone: npm link
claudex setup                              # checks prerequisites, links the skill into ~/.claude/skills
```

Uninstall: `claudex unsetup && npm uninstall -g claudex`.

## Use

```bash
cd ~/my-project            # Codex works here
claudex                    # run inside tmux/screen if you want to detach
/remote-control            # optional: continue from your phone or browser
```

Then just type. Messages go to Codex; replies come back as is. Run it again later with the same `--name` and the conversation continues.

| Option | |
|---|---|
| `--name N` | Session name others message, and the key of your Codex thread (default `codex-gateway`) |
| `--cwd DIR` | Codex's working folder (default: current folder) |
| `--approval P` | `on-request` (default: Codex asks you in chat), `auto` (Codex's auto-reviewer decides by risk), `untrusted`, `never` |
| `--add-dir DIR` | Extra folder Codex may write to (repeatable, remembered) |
| `--codex-model M`, `--codex-effort E` | Default model/effort for new threads (applies when the bridge starts) |
| `--no-proxy` | Claude answers you itself; only other sessions' messages are relayed |
| `--full` | Keep all tools/MCP servers (default is a lean relay) |

**Chat commands** (typed by you; messages from other sessions never count as commands):

| | |
|---|---|
| `//status` | Model, effort and folder of your Codex thread |
| `//model M [E]`, `//effort E`, `//models` | Switch model/effort (sticky), list models |
| `//yes`, `//yes-session`, `//no` | Answer a Codex approval request |
| `//add-dir P`, `//remove-dir P`, `//dirs` | Extra writable folders |
| `//cancel` | Interrupt the running Codex turn |
| `//new` | Start a fresh Codex thread |

## From other Claude sessions

- **Through claudex:** tell the session *"send `<question>` to codex-gateway and wait for the reply"*. Every message it sends goes to Codex
  (thread `<sender>@<gateway>`, in claudex's folder). Options go in an optional prefix: `CODEX(model=…,effort=…,cwd=/abs/path): …`.
  The reply comes back as `CODEX-REPLY [id] (automated answer …): <Codex's text>` and wakes the sender.
  Sessions on this machine must use the same permission mode as claudex (e.g. both `auto`), otherwise messages wait for manual approval.
- **Directly (fastest, no relay):** in a session with the skill, say *"ask Codex using the codex-gateway skill: …"*. It runs
  `codex-gateway ask --via <name> --cwd "$PWD" <key> …`, watches `codex-gateway watch --via <name>`, and is woken on completion.

## Bridge CLI

The bridge (one `codex app-server`, shared by everyone) starts automatically on the first `ask` and keeps running; `codex-gateway stop` stops it.
Threads and settings live in `~/.codex-gateway/` and survive restarts.

```
codex-gateway ask [--wait] [--via GW] [--cwd DIR] [--add-dir DIR] [--image PATH] [--model M] [--effort E] [--approval P] <conv> <prompt>
codex-gateway result <reqId> | media <reqId> | watch [--via GW] [--once|--notify] | next --via GW
codex-gateway status | info <conv> | set <conv> model=M effort=E | reset <conv> | cancel <conv|reqId>
codex-gateway approve [--session] [--via GW] [id] | deny [--via GW] [id] | policy <GW> [P] | dirs <GW> [add|remove DIR]
codex-gateway release <conv> | stop
```

`release` lets you open a thread in Codex's own app with `codex resume <threadId>` (see `info`).

## Limits

- The Codex app-server protocol is experimental and tested only with codex-cli 0.174.0 and Claude Code 2.1.336 on macOS.
- Each relayed message costs a few small Haiku calls, about 9–15 s end to end. Direct mode is about 4 s.
- The relay is told never to do work itself, but in auto mode its Bash isn't hard-limited to the bridge.
- A thread opened in the Codex app stays locked by Codex's background service; the bridge then reports a conflict instead of continuing it.
- Delivery across machines (Remote Control peers) works inbound; replies are sent but come with no read receipt.

## Repo

| | |
|---|---|
| `skill/codex-gateway/` | The Claude Code skill: `SKILL.md`, `scripts/codex-gateway.mjs` (bridge), `scripts/start-gateway.sh` (`claudex`), tmux-method scripts |
| `docs/EXPERIMENT.md` | Original PoC report: tmux vs App Server, latency and token measurements, and the verification notes behind each feature |
| `experiments/` | Small probes (app-server smoke test, model list, rate limits) |

## License

MIT. See [LICENSE](LICENSE).
