# claudex: Claude Code ↔ OpenAI Codex gateway

Date: 2026-12-04 · macOS arm64 · Claude Code 2.1.336 · codex-cli 0.174.0 (auth: **ChatGPT login**, no API key) · tmux 3.6a · node (Homebrew)

Everything below was measured by running real processes. Timing comes from Claude Code transcript
timestamps (`~/.claude/projects/*/*.jsonl`), the gateway event log, and `time.time()` calls in each session.

## Install

Requirements: macOS or Linux, Node ≥ 18, [Codex CLI](https://github.com/openai/codex) logged in with a ChatGPT account (`codex login`),
Claude Code (cross-session messaging + Monitor), and optionally tmux.

```bash
npm install -g github:shepelt/claudex     # or, from a clone: npm link
claudex setup                        # checks prerequisites, links the skill into ~/.claude/skills
```
It only creates symlinks and has no npm dependencies. Commands:
- `claudex [--name N] [--cwd DIR] [--codex-model M] [--codex-effort E] [--no-proxy] [--full]`: a Claude Code session in front of Codex,
  running in this terminal (wrap it in tmux or screen yourself). **Proxy mode is the default**: everything you type, in the terminal or over
  `/remote-control`, goes to one persistent Codex thread (`human@<name>`) working in the launch folder, and Codex's answer is shown as is.
  `//new` starts a fresh thread and `//status` shows the bridge. `CODEX:` messages from other Claude sessions are relayed too.
  `--no-proxy` makes Claude answer you itself.
- `codex-gateway ask` starts the bridge daemon in the background when it isn't running (verified: two concurrent asks started exactly one daemon), so no manual start or launchd setup is needed.
- `codex-gateway daemon | ask [--wait] [--model M] [--effort E] [--cwd DIR] <conv> <prompt> | result <reqId> | cancel <conv\|reqId> | info <conv> | set <conv> model=M effort=E | reset <conv> | watch [--via NAME] | release <conv> | status | stop`: the bridge CLI
- `claudex unsetup && npm uninstall -g claudex`: remove

Tested on: macOS (arm64), Claude Code 2.1.336, codex-cli 0.174.0. The Codex app-server protocol is marked experimental and may change.
For the tmux method, create `<workdir>/.codex/hooks.json` as shown in SKILL.md and trust it once in the Codex TUI.

## Layout

| Path | What |
|---|---|
| `skill/codex-gateway/SKILL.md` | The Claude Code skill (direct mode, gateway mode, client mode, tmux method) |
| `skill/codex-gateway/scripts/codex-gateway.mjs` | ~130-line daemon: one `codex app-server`, unix socket, conv→thread map, per-conv queue, JSONL events |
| `skill/codex-gateway/scripts/start-gateway.sh` | `claudex`: launches the Haiku relay session |
| `skill/codex-gateway/scripts/tmux-ask.sh` | Method A: send-keys + block on the Codex Stop-hook event |
| `skill/codex-gateway/scripts/codex-stop-hook.sh` | Codex Stop hook → JSONL event (Method A) |
| `experiments/` | App-server smoke test, proxy probe, rate-limit reader, legacy notify hook |
| `workspace/` (ignored) | Codex test workspace; `workspace/.codex/hooks.json` is the Method A hook config |
| `schema/` (ignored) | Regenerate with `codex app-server generate-json-schema --out schema` |

## Architecture

```
Claude A ──SendMessage "CODEX: …"──▶ Gateway Claude ──ask (unix sock, returns at once)──▶ codex-gateway daemon
   ▲  (idle)                           (ends turn, idle)                                    │ JSON-RPC stdio
   │                                         ▲                                              ▼
   │                                         │ Monitor: tail -F events.jsonl          codex app-server
   └──SendMessage "CODEX-REPLY…"──── Gateway Claude ◀── turn/completed → events.jsonl ◀──┘
```
Direct mode removes the gateway Claude: Claude A calls `ask` itself and arms its own filtered Monitor.

## What works (verified)

| Test | Result |
|---|---|
| Codex install/auth | Already installed; `codex login status` → "Logged in using ChatGPT". No API key used. |
| **Method B: App Server** | `initialize` → `initialized` → `thread/start` → `turn/start`; reads `item/completed` (agentMessage) + `turn/completed`. Works. |
| Multi-turn, same Codex thread | Yes. "17*23" → `391`; follow-up "divide your previous answer by 17" → `23`. Threads persist in `~/.codex-gateway/threads.json` (`thread/resume` on daemon restart). |
| **Method A: tmux** | Works with a Codex `Stop` hook as the completion signal (payload includes `last_assistant_message`). Multi-turn: "remember 7341" → `7341`. |
| Simple ping-pong A→Gateway→Codex→Gateway→A | Yes. |
| Async delegation, gateway idle while Codex works | Yes. Gateway ends its turn after `ask`; the Monitor event wakes it. |
| Idle wake-up of Claude A | Yes. An idle interactive session wakes when a cross-session message arrives. |
| Bidirectional | Yes. Gateway sent a query to idle Claude A unprompted; A woke and replied. |
| Concurrent requests (Claude A + Claude B) | Yes. Two Codex turns overlapped in separate threads (A 8.3 s, B 7.1 s); both files created correctly (`workspace/a/primes.py`, `workspace/b/wc.py`). |
| Direct mode (no gateway LLM) | Yes. Claude B: ask + own Monitor → woke on its event, 3.70 s round trip. |
| Skill | `~/.claude/skills/codex-gateway` was picked up live by running sessions. |

## What does not work / caveats

1. **Cross-session messages between sessions in different permission modes are held for manual approval.** The first
   request (Claude A in `auto` → gateway in a different mode) sat ~5 min until the user approved it. After both were set to `auto`,
   delivery was automatic. Fully unattended operation requires matching modes.
2. **Codex TUI + `-c key=value` hangs** (0.174.0): any `-c` override forces "embedded mode" (warning: *"Running without the
   shared background server…"*) and turns stayed "Working" for 2+ min with no answer. Without `-c`, the same prompt answered in 2 s.
   So Method A cannot inject `notify=[…]` via `-c`. It uses a project `.codex/hooks.json` `Stop` hook instead.
3. The Codex hook runs **inside Codex's shared background daemon**, not the tmux process, so it does not inherit tmux env vars.
   It must write to a fixed path.
4. First launch in a folder needs **two one-time TUI confirmations**: trust the folder, then trust the new hook. Hooks don't run until trusted.
5. tmux: text and `Enter` must be sent separately (`send-keys -l "…"`, short pause, `send-keys Enter`). Otherwise the TUI's
   paste-burst handling keeps the newline in the input box and the prompt is never submitted.
6. Codex runs a hidden title-generation turn. The legacy `notify` hook fired for it (`input-messages` = title prompt), so notify
   needs filtering. The `Stop` hook only fired for the real turn.
7. Monitor watches expire after at most 30 min. A long-lived gateway must re-arm (one small LLM turn per 30 min of idle time).
8. Only the model can call `SendMessage`; there is no CLI/script entry point, so the return hop in gateway mode needs a short LLM turn.
   (Direct mode avoids this.)
9. One daemon = one `GW_CWD` for all threads (deliberately minimal).

## Latency (measured)

Transport hop, SendMessage tool call → receiver transcript entry (receiver idle): **42–60 ms**. If the receiver is mid-turn,
the message waits until that turn ends (observed 0.9 s).

| Segment | Measured |
|---|---|
| Codex turn, trivial prompt (App Server) | 1.1–3.4 s (first turn of a new thread ~2.4–3.4 s) |
| Codex turn, create+run a small script | 7.1–8.3 s |
| Codex turn, tmux method (Stop-hook event) | 1.5–2.0 s |
| `turn/completed` → events.jsonl → Monitor notification injected into gateway | **0.23–0.4 s** (1.3 s when the gateway was busy) |
| Gateway wake → its `SendMessage` issued (one LLM call) | ~1.6–2.0 s |
| Idle Claude A: message arrival → first action | ~1.4–1.6 s |
| **End-to-end via gateway, trivial** (A's T0 before sending → A's T1 after reply) | **8.8 s** |
| End-to-end via gateway, small coding task (A and B concurrent) | 15.8 s / 16.3 s |
| **End-to-end direct mode** (B: ask + own Monitor) | **3.7 s** (Codex 1.5 s) |

The gateway Claude adds about 5 s per request (one LLM call to accept the request, one to relay the reply, plus wake-up overhead).

## Extra LLM inference / tokens (from transcripts)

Per request in **gateway mode**, the gateway Claude makes about 4 API calls:
`[recv msg → Bash ask] + [short ack text]` and `[Monitor event → SendMessage] + [short ack text]`.
Measured per call: output 30–260 tokens, cache-write 250–600 tokens, plus a cache read of the whole gateway context.
That was ~95–107k tokens here because this gateway session also ran the experiment; a dedicated fresh gateway would be ~25–45k.
Total ≈ **400–600 output + ~1.5k cache-write + 4× context cache-read** per request.

Claude A per request: ~3 calls to send (time/Bash, SendMessage, ack) + ~2 calls on wake. Its context was 43–48k cached.

Codex side (ChatGPT subscription, from `thread/tokenUsage/updated` `last`): ~16.8k input per turn (mostly cached, 13.7–17k),
5–33 output tokens for these prompts.

Idle cost: **zero tokens while waiting**. Wake-ups are pushed (Monitor / cross-session delivery). The bridge uses no LLM polling.
The only background cost is the Monitor re-arm every ≤30 min.

## tmux vs App Server

| | tmux + TUI | App Server (JSON-RPC) |
|---|---|---|
| Completion detection | Needs a Codex Stop hook (trusted once) or screen scraping | Native `turn/completed` notification |
| Output capture | Hook `last_assistant_message`, or `capture-pane` (ANSI/TUI noise) | Structured `item/completed` (agentMessage, commands, file changes) |
| Multi-turn | Yes (one TUI = one thread) | Yes, many threads in one process |
| Concurrency | One TUI per conversation; serial within a pane | Many threads concurrently in one process (verified) |
| Token usage / errors | Not exposed | `thread/tokenUsage/updated`, `turn.error` |
| Fragility | Paste-burst/Enter quirk, `-c` hang, trust prompts, TUI layout changes | Protocol marked "[experimental]"; schema generated from the binary |
| Human observability | Can `tmux attach` and watch/intervene | Headless (thread visible later via `codex resume`) |
| Verdict | Good for watching/debugging | **Use for the gateway** |

## Talking to a gateway Codex thread directly (human access)

Verified:
- **Watch / take over in the Codex TUI:** `codex resume <threadId>` (ids are in `~/.codex-gateway/threads.json` or `codex-gateway.mjs status`).
  The full history is visible. While the gateway daemon has the thread loaded, the TUI shows *"This conversation is open in another app"*
  and is read-only. Options there: `f` fork (your own branch) or `r` retry. After `codex-gateway.mjs release <conv>` (or a daemon restart),
  `r` takes over and you can chat in the same thread. Tested: the human asked "count of the last numbers", Codex answered `15` from gateway context.
- **Handing back does not work automatically:** after a TUI takeover, Codex's shared background daemon (which the TUI uses) keeps the write lock
  after the TUI exits (`thread-store conflict: … already has an active writer`). The gateway now returns this as an error instead of silently
  starting a new thread (the first version did that and lost context). The workaround is to release/restart the shared daemon
  (`codex app-server daemon restart`, which interrupts other TUI work) or keep using a fork.
- `codex agents` (Agent Command Center) and the Codex desktop app (`codex app`) browse sessions from the same store. Not tested here.

Not verified:
- Pointing the bridge at the shared daemon (`codex app-server proxy`, socket `~/.codex/app-server-control/app-server-control.sock`)
  would let the gateway and the TUI share one live server with no lock handoff. Plain newline JSON-RPC got no response
  (probably WebSocket framing), so it was not pursued.
- `codex remote-control start|pair` (experimental) enables remote control of the daemon, presumably from ChatGPT web or mobile. Not tested.

## One-command gateway launcher (Haiku)

`claudex [--name codex-gateway] [--model claude-haiku-5-5] [--cwd DIR]`
starts the bridge daemon if needed, then a Claude Code session with the relay rules in `--append-system-prompt`
(they survive `/clear`) and a first message that arms the Monitor. It runs in the current terminal. It clears inherited
`CLAUDE_CODE_*` session variables, so it registers as its own session even when started from inside another Claude session.
The default is a lean relay (`--effort low`, only Bash/Monitor/SendMessage/ToolSearch/TaskStop, Bash limited to the bridge,
no MCP servers; slash commands and skills stay available): ~7.6k–16k context per call versus ~60k, and 4.5× fewer cached tokens re-read. `--full` turns this off. (An earlier version also passed `--disable-slash-commands`, which removed `/remote-control`; it was dropped.)

Measured with Haiku 5.5 as the gateway (A and B sent at the same moment, then one follow-up):
- Concurrent: both got `97` back; round trips 14.9 s / 15.1 s. The gateway handled both messages and both events in one burst.
- Multi-turn follow-up "add 1" → `98`, 9.4 s (Opus gateway earlier: 8.8 s). Haiku was not faster end to end: it took extra
  "thinking" calls, and most of the time goes to the clients' own turns and wake-ups.
- Gateway cost: 8 Haiku calls in total for startup plus 2 relayed requests: 1.5k output, 36k cache-write, 432k cache-read.
  Its context was ~60k from the start, almost all of it the tool, MCP and skill definitions this machine loads into every session.
  `--tools`/`--allowedTools` and fewer MCP servers would shrink it.

## Proxy mode (verified)

Started in a test folder, then typed into the session:
1. "Create notes.txt … tell me the folder and list files" → Codex created `notes.txt` in the launch folder; the answer was shown as is
   (Haiku ran only the bridge's `ask` and `result`).
2. "What file did you create a moment ago?" → "I created notes.txt." (same thread)
3. `//new`, then "What file did you create earlier?" → "NONE" (fresh thread)
4. Meanwhile Claude A sent `CODEX: Reply with exactly PEER-OK` → it got `CODEX-REPLY [...]: PEER-OK`.

Fidelity: the first version appended the relay rules to Claude Code's system prompt, and Haiku paraphrased Codex's answer
(it added an intro and turned paragraphs into bullets). Now the rules **replace** the system prompt (`--system-prompt`).
Comparing the transcript reply with `codex-gateway result <reqId>` gave a character-for-character match, including bold, inline code
and a list. `CLAUDEX_SYSMODE=append` restores the old behavior.

Quiet output: each gateway watches only its own requests (`codex-gateway watch --via <name>`, requests tagged with `ask --via`).
Others' events no longer wake it, and an event shows as a single line `codex done <reqId> conv=… status=…`.

Caveat: Claude is told never to do the work itself, but in auto mode its Bash isn't technically limited to the bridge
(`--allowedTools` only pre-approves commands). In an earlier non-proxy run, Haiku answered a file question itself with `cat`.

## Several gateways

Run one `claudex` per project, for example `cd ~/projB && claudex --name codex-b`. They share one bridge (one Codex process), but each
gateway sees only its own requests. A peer's `CODEX:` request runs in that gateway's folder (unless `CODEX(cwd=…)` overrides it) and in
a thread per peer and gateway (`claudeA@codex-b`), so asking two gateways never mixes contexts. Verified: Claude A asked codex-b
"run pwd" and got codex-b's folder back.

## Messages from other sessions

Every message another Claude session sends to `claudex` goes to Codex; the `CODEX:` / `CODEX(k=v):` prefix is optional and only sets options.
Replies are marked `CODEX-REPLY [reqId] (automated answer from Codex via <gateway>; no reply needed…)` so the two models don't keep
answering each other. Verified: Claude A sent a plain message, got Codex's answer, and did not reply back (exactly one Codex turn).
Also observed: a message from a session on **another machine** (over Remote Control) reached `claudex`. Its reply back across machines
hasn't been checked yet.

## Images

- **In:** `codex-gateway ask --image <path> …` attaches a local image as Codex `localImage` input. Verified: Codex correctly described a
  generated red/blue test image without opening any file. In `claudex`, images whose file path the model can see
  (Claude Code shows pasted images as `[Image: source: <path>]`) are forwarded this way.
- **Out:** `codex-gateway media <reqId>` lists image/video/PDF files that exist and are mentioned in Codex's answer (markdown links, code
  spans, bare paths; relative paths resolve against the request's cwd). Verified with two SVGs, one in a subfolder. `claudex` sends them
  with `SendUserFile`, which Claude Code only offers while `/remote-control` is active (verified), so they show up on your phone or in the browser.
- Verified end to end on a phone over Remote Control: "show me one" brought Codex's over-paint up inline in the chat.
  Two fixes were needed: paths with spaces in `](</…>)` links (Nextcloud's `game dev/…`), and `Read` in claudex's tools
  (Claude Code treats `SendUserFile` as a file read: "that action is disabled" otherwise).
- Not yet verified: attaching an image *from* the phone (whether the upload comes with a file path the model can see).

## Approvals in chat (Codex asks, you answer)

Approval policy is a launch parameter: `claudex --approval on-request|never|untrusted|auto` (default `on-request`). `auto` is Codex's own
auto mode: requests go to its `auto_review` agent, which approves or denies by risk, and claudex shows one line per decision. Verified: a copy out
of the sandbox was auto-approved as low risk (`codex auto-review approved (risk low) …`), with no human prompt, in about 12 s. It is stored per gateway, and
`codex-gateway policy <gw> [P]` shows or changes it; `ask --approval P` overrides it for one request. Direct `ask` calls without `--via` default to `never`.
Verified: `never` meant blocked, with no request ("approval policy prevents me from requesting permission"); `on-request` produced an approval request; an invalid value is rejected. When Codex wants to
leave its sandbox (for example to copy into Nextcloud), the bridge holds Codex's approval request and logs it. `claudex` shows
`Codex asks [id] (conv): run: cp … - //yes, //yes-session or //no`. Answer in chat, or use `codex-gateway approve|deny [--session] --via <gw> [id]`.
Requests from other sessions are approved by the gateway's human too; peers can't answer. Verified on an isolated bridge: blocked, then asked,
then `//yes` copied the file. `//no` gave "permission request was declined"; nothing was written.

## Cancel, inspect, switch model (verified on an isolated test bridge)

- `codex-gateway cancel <conv|reqId>`: `turn/interrupt` on the running turn and drop that conversation's queued requests. The event
  shows `status: interrupted` within a second, queued requests show `cancelled`, other conversations keep running, and the thread stays usable.
- `codex-gateway info <conv>`: the model, effort, cwd and sandbox of the last turn (from Codex's rollout record), plus the next turn's settings.
- `codex-gateway set <conv> model=M effort=E`: sticky per-conversation settings.
- In `claudex`: `//cancel`, `//status`, `//model M [E]`, `//effort E`, `//models`.

## Choosing the Codex model

- Per request: `codex-gateway ask --model gpt-6-luna --effort low <conv> "..."`. The setting sticks to that conversation's thread.
- Via a gateway session: send `CODEX(model=gpt-6-luna,effort=low): ...` instead of `CODEX: ...`.
- Default for new threads: `claudex --codex-model M --codex-effort E` (or `GW_CODEX_MODEL` / `GW_CODEX_EFFORT` for `codex-gateway daemon`).
  This only applies when the daemon starts, so run `codex-gateway stop` first to change it.
- Available models for your account: `node experiments/models.mjs`. Verified: the thread's rollout file records the chosen model.

## Working directory per request (Codex as a subagent for any project)

`codex-gateway ask --cwd /path/to/project <conv> "..."` (via a gateway: `CODEX(cwd=/path/to/project): ...`) sets the thread's
working directory and sandbox write root (`workspaceWrite`, `writableRoots=[cwd]`). It also works for an existing thread.
Verified: a thread in `p1` created files there; when it tried to write to a sibling `p2`, it was **blocked** ("operation not permitted").
Note that Codex's workspace-write sandbox always allows `/tmp` as well.

Extra writable folders: `ask --add-dir DIR` (repeatable, per request); `codex-gateway dirs <gateway> add|remove DIR` (remembered for every
request through that gateway, including peers'); in `claudex` chat: `//add-dir <path>`, `//remove-dir <path>`, `//dirs`; or
`claudex --add-dir DIR` at launch. Verified: add, then write works; remove, then the same thread is blocked again; a missing folder is rejected. Verified: with `--add-dir extra`, Codex wrote to `extra/` and was still blocked from a sibling `other/`.

## Reusable pieces

- `skill/codex-gateway/scripts/codex-gateway.mjs`: `daemon | ask [--wait] <conv> <prompt> | release <conv> | status | stop`
- `skill/codex-gateway/scripts/tmux-ask.sh <tmux-session> "<prompt>"`
- Skill: `~/.claude/skills/codex-gateway/SKILL.md`

## Using it from another Claude Code session

**Direct (recommended, fastest, no gateway LLM):** say "ask Codex … (codex-gateway skill)". The skill makes the session:
1. Start the daemon if needed.
2. Arm `Monitor: tail -n0 -F ~/.codex-gateway/events.jsonl | grep --line-buffered '"conv":"<key>"'`.
3. Run `ask <key> "<prompt>"` and end its turn. It is woken by the event.

**Via a gateway session:** run the gateway session with the skill in "Gateway mode". Clients
`SendMessage(to="<gateway name>", message="CODEX: <prompt>")` and go idle. Replies come back as `CODEX-REPLY [reqId]: …`.
Both sessions must be in the same permission mode.

## License

MIT. See [LICENSE](LICENSE).
