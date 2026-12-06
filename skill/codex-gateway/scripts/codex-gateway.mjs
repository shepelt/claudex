#!/usr/bin/env node
// Minimal Codex gateway: one `codex app-server` (JSON-RPC over stdio) shared by many conversations.
//   daemon                 start the bridge (spawns codex app-server, listens on a unix socket)
//   ask <conv> <prompt>    submit a turn asynchronously; prints {"reqId":...} and exits at once
//                          (starts the daemon in the background if needed; default folder = GW_CWD or caller cwd)
//   ask --wait <conv> <p>  same, but block until the turn completes and print the answer
//   ask --model M --effort E ...   per-request Codex model / reasoning effort (sticks to that thread)
//   ask --add-dir DIR ...  extra folder Codex may write to besides cwd (repeatable)
//   ask --image PATH ...    attach a local image (repeatable)
//   ask --cwd DIR ...       working dir (and sandbox write root) for that thread; default: the daemon's GW_CWD
// Defaults for new threads: GW_CODEX_MODEL, GW_CODEX_EFFORT env vars of the daemon (else Codex's own default)
//   watch [--via NAME]    follow finished turns as one short line each (for Claude Code's Monitor)
//   watch --via NAME --once   wait for the next event(s), print, exit (cursor file: nothing missed between runs)
//   watch --via NAME --notify wait until there are new events, print 'codex news', exit (consumes nothing)
//   next --via NAME        print and consume the new events (after --notify)
//   ask --via NAME ...     tag a request with the gateway that sent it
//   media <reqId>          image/video/pdf files that exist and are mentioned in the answer (absolute paths)
//   result <reqId>         print the full answer of a finished request
//   dirs <gateway> [add DIR|remove DIR|clear]   extra writable folders for every request sent --via that gateway (persisted)
//   policy <gateway> [never|on-request|untrusted|auto]   Codex approval policy for that gateway's requests (persisted; default on-request)
//   ask --approval P ...    per-request approval policy
//   approve [--session] [--via GW] [id] / deny [--via GW] [id]   answer a Codex approval request (gateway requests run with approvals on-request)
//   cancel <conv|reqId>    interrupt the running Codex turn (and drop queued requests) of that conversation
//   info <conv>            model / effort / cwd of the conversation's Codex thread (last turn and next turn)
//   set <conv> model=M effort=E   sticky per-conversation settings ('-' clears)
//   reset <conv>           forget the conversation's thread (next ask starts fresh)
//   release <conv>         unload the thread so a human can open it with `codex resume <threadId>`
//   status                 show conversations / threads / busy state
//   stop                   stop the daemon
// Every finished turn is appended as ONE JSON line to $GW_HOME/events.jsonl, so an idle
// Claude Code session can be woken by `Monitor: tail -n0 -F events.jsonl` (no LLM polling).
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import os from 'node:os';

const HOME = process.env.GW_HOME || path.join(os.homedir(), '.codex-gateway');
const SOCK = path.join(HOME, 'gw.sock');
const EVENTS = path.join(HOME, 'events.jsonl');
// Whole new lines of events.jsonl after byte offset `off`, keeping those of gateway `via` (all if none). Returns the events and the new offset.
function readNew(off, via) {
  const size = fs.existsSync(EVENTS) ? fs.statSync(EVENTS).size : 0;
  if (size < off) off = 0;                                       // file was truncated
  if (size === off) return { lines: [], off };
  const buf = Buffer.alloc(size - off); const fd = fs.openSync(EVENTS, 'r'); fs.readSync(fd, buf, 0, buf.length, off); fs.closeSync(fd);
  const text = buf.toString('utf8'), whole = text.slice(0, text.lastIndexOf('\n') + 1);
  const lines = whole.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(e => e && (!via || e.via === via));
  return { lines, off: off + Buffer.byteLength(whole) };
}
// Is a `watch --once/--notify --via NAME` alive? (it keeps its pid in watch-NAME.pid)
function watcherAlive(via) {
  const lock = path.join(HOME, `watch-${via.replace(/[^\w.-]/g, '_')}.pid`);
  const pid = fs.existsSync(lock) ? Number(fs.readFileSync(lock, 'utf8')) : 0;
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
const fmtEvent = e => e.event === 'codex.autoreview' ? `codex auto-review ${e.status}${e.risk ? ` (risk ${e.risk})` : ''} conv=${e.conv}: ${e.what}`
  : e.event === 'codex.approval.requested' ? `codex approval ${e.approvalId} conv=${e.conv}: ${e.what}${e.reason ? ` (reason: ${e.reason})` : ''}`
  : `codex done ${e.reqId} conv=${e.conv} status=${e.status}`;
const THREADS = path.join(HOME, 'threads.json');
const CWD = process.env.GW_CWD || process.cwd();
const DEF_MODEL = process.env.GW_CODEX_MODEL || undefined, DEF_EFFORT = process.env.GW_CODEX_EFFORT || undefined;
fs.mkdirSync(HOME, { recursive: true });

const [cmd, ...rest] = process.argv.slice(2);
const POLICIES = ['never', 'on-request', 'untrusted', 'auto'];   // Codex approval policies; 'auto' = on-request reviewed by Codex's auto_review agent
process.on('unhandledRejection', e => { console.error(`codex-gateway: ${e.message}`); process.exit(1); });

function connectOnce(msg) {
  return new Promise((res, rej) => {
    const s = net.connect(SOCK);
    let buf = '';
    s.on('connect', () => s.write(JSON.stringify(msg) + '\n'));
    s.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); const m = JSON.parse(line); if (m.final) { s.end(); res(m); } else process.stdout.write(JSON.stringify(m) + '\n'); } });
    s.on('error', rej);
    if (!msg.wait) s.setTimeout(15000, () => { s.destroy(); console.error(`codex-gateway: no reply from bridge for '${msg.op}' (it may be older than this client): run codex-gateway stop, the next ask restarts it`); process.exit(1); });
  });
}

// Start the daemon in the background if it is not running (used by `ask`). A lock file prevents two clients racing.
async function ensureDaemon() {
  const lock = path.join(HOME, 'start.lock');
  let mine = false;
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); mine = true; }
  catch { if (Date.now() - fs.statSync(lock).mtimeMs > 20000) { fs.rmSync(lock, { force: true }); return ensureDaemon(); } }
  if (mine) {
    const out = fs.openSync(path.join(HOME, 'daemon.log'), 'a');
    spawn(process.execPath, [new URL(import.meta.url).pathname, 'daemon'], { detached: true, stdio: ['ignore', out, out], env: { ...process.env, GW_CWD: CWD } }).unref();
    console.error(`codex-gateway: started bridge daemon (cwd ${CWD})`);
  }
  for (let i = 0; i < 100; i++) {           // wait up to ~20s for the socket
    await new Promise(r => setTimeout(r, 200));
    if (await connectOnce({ op: 'status' }).then(() => true, () => false)) { if (mine) fs.rmSync(lock, { force: true }); return; }
  }
  if (mine) fs.rmSync(lock, { force: true });
  throw new Error(`bridge daemon did not start; see ${path.join(HOME, 'daemon.log')}`);
}

async function client(msg, { autostart = false } = {}) {
  try { return await connectOnce(msg); }
  catch (e) {
    if (!autostart || !['ENOENT', 'ECONNREFUSED'].includes(e.code)) { console.error(`codex-gateway: daemon not running (${SOCK}). Start it with: codex-gateway daemon  (or run claudex)`); process.exit(1); }
    await ensureDaemon(); return connectOnce(msg);
  }
}

if (cmd === 'ask') {
  let wait = false, model, effort, cwd, via, approval; const images = [], addDirs = [];
  while (rest[0]?.startsWith('--')) { const f = rest.shift(); if (f === '--wait') wait = true; else if (f === '--model') model = rest.shift(); else if (f === '--effort') effort = rest.shift(); else if (f === '--cwd') cwd = path.resolve(rest.shift()); else if (f === '--via') via = rest.shift(); else if (f === '--image') images.push(path.resolve(rest.shift())); else if (f === '--add-dir') addDirs.push(path.resolve(rest.shift())); else if (f === '--approval') approval = rest.shift(); else { console.error(`unknown flag ${f}`); process.exit(2); } }
  const [conv, ...words] = rest;
  const prompt = words.join(' ') || fs.readFileSync(0, 'utf8');
  for (const im of images) if (!fs.existsSync(im)) { console.error(`codex-gateway: image not found: ${im}`); process.exit(2); }
  if (approval && !POLICIES.includes(approval)) { console.error(`codex-gateway: --approval must be one of ${POLICIES.join(', ')}`); process.exit(2); }
  const r = await client({ op: 'ask', conv, prompt, wait, model, effort, cwd, via, images, addDirs, approval }, { autostart: true });
  console.log(JSON.stringify(r.result));
  if (via && !wait && !watcherAlive(via)) console.log(`WATCH NOT RUNNING: no event watch for '${via}' is running, so you would never hear back. Start it now (run_in_background).`);
  process.exit(r.result?.error ? 1 : 0);
} else if (cmd === 'next') {              // print and consume this gateway's events since the last `next`/`watch --once` (pairs with watch --notify)
  const via = rest.includes('--via') ? rest[rest.indexOf('--via') + 1] : undefined;
  const cur = path.join(HOME, `cursor-${(via ?? 'all').replace(/[^\w.-]/g, '_')}`);
  const r = readNew(fs.existsSync(cur) ? Number(fs.readFileSync(cur, 'utf8')) : (fs.existsSync(EVENTS) ? fs.statSync(EVENTS).size : 0), via);
  fs.writeFileSync(cur, String(r.off));
  console.log(r.lines.length ? r.lines.map(fmtEvent).join('\n') : 'no new events');
  if (via && watcherAlive(via)) console.log('(the watch is still running: do not start another one)');
  process.exit(0);
} else if (cmd === 'watch') {             // follow events, one compact line per finished turn; --via NAME = only that gateway's requests
  const via = rest.includes('--via') ? rest[rest.indexOf('--via') + 1] : undefined, once = rest.includes('--once');
  fs.closeSync(fs.openSync(EVENTS, 'a'));
  const fmt = e => e.event === 'codex.autoreview' ? `codex auto-review ${e.status}${e.risk ? ` (risk ${e.risk})` : ''} conv=${e.conv}: ${e.what}`
    : e.event === 'codex.approval.requested' ? `codex approval ${e.approvalId} conv=${e.conv}: ${e.what}${e.reason ? ` (reason: ${e.reason})` : ''}`
    : `codex done ${e.reqId} conv=${e.conv} status=${e.status}`;
  const notify = rest.includes('--notify');
  if (once || notify) {   // wait for the next event(s) of this gateway, print them, exit. A cursor file means none are missed between runs.
    // --notify: don't print or consume the events; just exit with "codex news" once there are any. The caller then runs
    // `next --via NAME` in the foreground, so an event is consumed only when it is actually read.
    const cur = path.join(HOME, `cursor-${(via ?? 'all').replace(/[^\w.-]/g, '_')}`);
    // One watcher per gateway: starting it again while one is alive is harmless, so the relay may (re)start it on every turn.
    const lock = cur.replace('cursor-', 'watch-') + '.pid';
    const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
    const holder = fs.existsSync(lock) ? Number(fs.readFileSync(lock, 'utf8')) : 0;
    if (holder && holder !== process.pid && alive(holder)) { console.log('watch already running'); process.exit(0); }
    fs.writeFileSync(lock, String(process.pid));
    process.on('exit', () => { try { if (Number(fs.readFileSync(lock, 'utf8')) === process.pid) fs.unlinkSync(lock); } catch {} });
    for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => process.exit(0));
    let off = fs.existsSync(cur) ? Number(fs.readFileSync(cur, 'utf8')) : fs.statSync(EVENTS).size;
    if (notify) {
      if (!fs.existsSync(cur)) fs.writeFileSync(cur, String(off));
      await new Promise(r => setTimeout(r, 2000));                // let a `next` started alongside us consume first
      for (;;) {
        const { lines } = readNew(Number(fs.readFileSync(cur, 'utf8')), via);
        if (lines.length) { console.log('codex news'); process.exit(0); }
        await new Promise(r => setTimeout(r, 500));
      }
    }
    for (;;) {
      const size = fs.statSync(EVENTS).size;
      if (size < off) off = 0;                                   // file was truncated
      if (size > off) {
        const buf = Buffer.alloc(size - off); const fd = fs.openSync(EVENTS, 'r'); fs.readSync(fd, buf, 0, buf.length, off); fs.closeSync(fd);
        const text = buf.toString('utf8'); const end = text.lastIndexOf('\n') + 1;   // only whole lines
        const out = text.slice(0, end).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } })
          .filter(e => e && (!via || e.via === via)).map(fmt);
        off += Buffer.byteLength(text.slice(0, end)); fs.writeFileSync(cur, String(off));
        if (out.length) { console.log(out.join('\n')); process.exit(0); }
      }
      await new Promise(r => setTimeout(r, 500));
    }
  }
  const t = spawn('tail', ['-n0', '-F', EVENTS], { stdio: ['ignore', 'pipe', 'ignore'] });
  readline.createInterface({ input: t.stdout }).on('line', l => {
    let e; try { e = JSON.parse(l); } catch { return; }
    if (via && e.via !== via) return;
    console.log(fmt(e));
  });
  await new Promise(() => {});
} else if (cmd === 'media') {             // existing image/video/pdf files mentioned in a finished answer, one absolute path per line
  const id = rest[0]; const lines = fs.existsSync(EVENTS) ? fs.readFileSync(EVENTS, 'utf8').trim().split('\n').reverse() : [];
  const ev = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).find(e => e?.reqId === id && e.event === 'codex.turn.completed');
  if (!ev) { console.error(`codex-gateway: no finished request ${id}`); process.exit(1); }
  const text = ev.text ?? '', base = ev.cwd ?? CWD, found = new Set();
  const EXT = /\.(png|jpe?g|gif|webp|svg|mp4|mov|webm|pdf)$/i, cands = [];
  for (const m of text.matchAll(/\]\(<([^>\n]+)>\)/g)) cands.push(m[1]);           // [x](</path with spaces.png>)
  for (const m of text.matchAll(/\]\(([^)\s<>]+)\)/g)) cands.push(m[1]);          // [x](path.png) / (path%20x.png)
  for (const m of text.matchAll(/`([^`\n]+)`/g)) cands.push(m[1]);                  // `path with spaces.png`
  for (const m of text.matchAll(/(?:^|[\s"'(])((?:~|\.{0,2}\/|\w)[^\s"'<>()`\]]*)/g)) cands.push(m[1]);   // bare path
  for (let c of cands) {
    c = c.trim().replace(/[.,:;]+$/, '').replace(/#L?\d+(-L?\d+)?$/, '');
    if (!EXT.test(c)) continue;
    try { if (/%[0-9a-f]{2}/i.test(c)) c = decodeURIComponent(c); } catch {}
    let p = c.replace(/^file:\/\//, '').replace(/^~(?=\/)/, os.homedir()); p = path.isAbsolute(p) ? p : path.resolve(base, p);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) found.add(p);
  }
  for (const p of found) console.log(p); process.exit(0);
} else if (cmd === 'result') {            // print the full Codex answer of a finished request (from events.jsonl)
  const id = rest[0]; const lines = fs.existsSync(EVENTS) ? fs.readFileSync(EVENTS, 'utf8').trim().split('\n').reverse() : [];
  const ev = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).find(e => e?.reqId === id && e.event === 'codex.turn.completed');
  if (!ev) { console.error(`codex-gateway: no finished request ${id}`); process.exit(1); }
  console.log(ev.status === 'completed' ? ev.text : `[${ev.status}] ${ev.error ?? ev.text ?? ''}`); process.exit(0);
} else if (cmd === 'approve' || cmd === 'deny') {   // approve [--session] [--via GW] [approvalId] | deny [--via GW] [approvalId]  (default: latest pending of that gateway)
  let via, id, decision = cmd === 'deny' ? 'deny' : 'accept';
  while (rest.length) { const a = rest.shift(); if (a === '--via') via = rest.shift(); else if (a === '--session') decision = 'session'; else id = a; }
  const r = await client({ op: 'approve', via, id, decision }); console.log(JSON.stringify(r.result)); process.exit(r.result?.error ? 1 : 0);
} else if (cmd === 'policy') {            // per-gateway Codex approval policy: policy <gateway> [never|on-request|untrusted]
  const [gw, pol] = rest;
  if (pol && !POLICIES.includes(pol)) { console.error(`codex-gateway: policy must be one of ${POLICIES.join(', ')}`); process.exit(2); }
  const r = await client({ op: 'policy', gw, policy: pol }); console.log(JSON.stringify(r.result)); process.exit(r.result?.error ? 1 : 0);
} else if (cmd === 'dirs') {              // per-gateway extra writable folders: dirs <gateway> [add DIR | remove DIR | clear]
  const [gw, action, dir] = rest;
  const abs = dir ? path.resolve(dir.replace(/^~(?=$|\/)/, os.homedir())) : undefined;
  if (action === 'add' && !(abs && fs.existsSync(abs) && fs.statSync(abs).isDirectory())) { console.error(`codex-gateway: not a folder: ${abs}`); process.exit(2); }
  const r = await client({ op: 'dirs', gw, action, dir: abs }); console.log(JSON.stringify(r.result)); process.exit(r.result?.error ? 1 : 0);
} else if (cmd === 'cancel') {            // interrupt a running turn: cancel <conv | reqId>; also drops queued requests of that conv
  const r = await client({ op: 'cancel', target: rest[0] }); console.log(JSON.stringify(r.result)); process.exit(r.result?.error ? 1 : 0);
} else if (cmd === 'info') {              // model / effort / cwd actually used by a conversation's Codex thread
  const r = await client({ op: 'info', conv: rest[0] }); console.log(JSON.stringify(r.result, null, 2)); process.exit(0);
} else if (cmd === 'set') {               // sticky settings for a conversation: set <conv> [model=M] [effort=E]  (value '-' clears)
  const kv = Object.fromEntries(rest.slice(1).map(a => a.split('=')));
  const r = await client({ op: 'set', conv: rest[0], ...kv }); console.log(JSON.stringify(r.result)); process.exit(0);
} else if (cmd === 'reset') {             // forget a conversation's thread; the next ask starts a fresh Codex thread
  const r = await client({ op: 'reset', conv: rest[0] }); console.log(JSON.stringify(r.result)); process.exit(0);
} else if (cmd === 'release') {           // hand a conversation's Codex thread to a human (codex resume <threadId>)
  const r = await client({ op: 'release', conv: rest[0] }); console.log(JSON.stringify(r.result)); process.exit(0);
} else if (cmd === 'status' || cmd === 'stop') {
  const r = await client({ op: cmd }); console.log(JSON.stringify(r.result, null, 2)); process.exit(0);
} else if (cmd !== 'daemon') {
  console.error('usage: codex-gateway daemon | ask [--wait] [--model M] [--effort E] [--cwd DIR] <conv> <prompt> | result <reqId> | reset <conv> | release <conv> | status | stop'); process.exit(2);
}

// ---------------- daemon ----------------
const log = (...a) => console.error(new Date().toISOString(), ...a);
const app = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'inherit'] });
app.on('exit', c => { log('app-server exited', c); process.exit(1); });
let rid = 0; const pending = new Map();
const rpc = (method, params) => new Promise((res, rej) => { const id = ++rid; pending.set(id, { res, rej }); app.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });

const threads = fs.existsSync(THREADS) ? JSON.parse(fs.readFileSync(THREADS, 'utf8')) : {}; // conv -> threadId
const loaded = new Set();            // threadIds live in this app-server process
const byThread = new Map();          // threadId -> {conv, reqId, t0, text, waiters, prompt}
const queues = new Map();            // conv -> [jobs] (one turn at a time per conversation)
const usage = new Map();
const approvals = new Map();                         // approvalId -> pending Codex approval request
const SETTINGS = path.join(HOME, 'settings.json');   // conv -> {model, effort}, applied to every turn of that conv
const settings = fs.existsSync(SETTINGS) ? JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) : {};
let modelCache;
async function modelInfo(id) { modelCache ??= (await rpc('model/list', {})).data; return modelCache.find(m => m.id === id) ?? modelCache.find(m => m.isDefault); }
function lastTurnContext(tid) {                       // Codex records model/effort/cwd per turn in its rollout file
  const root = path.join(os.homedir(), '.codex', 'sessions'); let file;
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.includes(tid)) file = p; } };
  try { walk(root); } catch {}
  if (!file) return null;
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').reverse();
  for (const l of lines) { try { const j = JSON.parse(l); if (j.type === 'turn_context') return j.payload; } catch {} }
  return null;
}             // threadId -> last tokenUsage
let seq = 0;

readline.createInterface({ input: app.stdout }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id != null && !m.method) { const p = pending.get(m.id); pending.delete(m.id); return m.error ? p?.rej(new Error(JSON.stringify(m.error))) : p?.res(m.result); }
  if (m.id != null && m.method) { // server->client request: approvals are held until a human answers (approve/deny); anything else is declined
    const p = m.params || {}, job = byThread.get(p.threadId);
    if (/requestApproval$/.test(m.method) && job) {
      const aid = `a${(++seq).toString(36)}`;
      const what = m.method.includes('commandExecution') ? `run: ${p.command ?? '(command)'}${p.cwd ? ` (in ${p.cwd})` : ''}`
        : m.method.includes('fileChange') ? `change files${p.grantRoot ? ` under ${p.grantRoot}` : ''}`
        : `extra permissions: ${JSON.stringify(p.permissions)}`;
      approvals.set(aid, { rpcId: m.id, method: m.method, params: p, conv: job.conv, via: job.via, reqId: job.reqId });
      fs.appendFileSync(EVENTS, JSON.stringify({ event: 'codex.approval.requested', approvalId: aid, reqId: job.reqId, conv: job.conv, via: job.via, what, reason: p.reason ?? undefined, ts: new Date().toISOString() }) + '\n');
      log('approval requested', aid, m.method); return;
    }
    log('server request declined', m.method);
    app.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method.includes('permissions') ? { permissions: {} } : { decision: 'decline' } }) + '\n'); return;
  }
  const p = m.params || {};
  if (m.method === 'thread/tokenUsage/updated') usage.set(p.threadId, p.tokenUsage);
  if (m.method === 'item/completed' && p.item?.type === 'agentMessage') { const j = byThread.get(p.threadId); if (j) j.text = p.item.text; }
  if (m.method === 'turn/completed') finish(p.threadId, p.turn);
  if (m.method === 'item/autoApprovalReview/completed') {            // Codex's auto-review agent decided an approval request
    const j = byThread.get(p.threadId), a = p.action ?? {};
    const what = a.command ?? (a.program ? [a.program, ...(a.argv ?? [])].join(' ') : a.type ?? 'action');
    fs.appendFileSync(EVENTS, JSON.stringify({ event: 'codex.autoreview', reqId: j?.reqId, conv: j?.conv, via: j?.via, status: p.review?.status,
      risk: p.review?.riskLevel ?? undefined, rationale: p.review?.rationale ?? undefined, what, ts: new Date().toISOString() }) + '\n');
  }
});

function finish(threadId, turn) {
  const j = byThread.get(threadId); if (!j) return;
  byThread.delete(threadId);
  const u = usage.get(threadId);
  const ev = { event: 'codex.turn.completed', reqId: j.reqId, conv: j.conv, via: j.via, cwd: j.cwd ?? CWD, threadId, status: turn.status,
    ms: Date.now() - j.t0, tokens: u?.last ?? u, text: j.text ?? '', error: turn.error ?? undefined, ts: new Date().toISOString() };
  fs.appendFileSync(EVENTS, JSON.stringify(ev) + '\n');      // <- the wake-up signal
  j.waiters.forEach(w => w(ev));
  const q = queues.get(j.conv); q.shift(); if (q.length) run(q[0]);
}

async function threadFor(conv, cwd, policy = 'never') {
  let tid = threads[conv];
  if (tid && !loaded.has(tid)) {
    try { await rpc('thread/resume', { threadId: tid }); loaded.add(tid); log('resumed', conv, tid); }
    catch (e) { // never silently fork a conversation: surface the conflict (e.g. thread open in the Codex TUI / shared daemon)
      if (/active writer/.test(e.message)) throw new Error(`thread ${tid} is open in another Codex client (TUI/app). Close it there, or wait for it to unload, then retry.`);
      log('resume failed, new thread', conv, e.message); tid = null; }
  }
  if (!tid) {
    const r = await rpc('thread/start', { cwd: cwd || CWD, approvalPolicy: policy, sandbox: 'workspace-write', model: DEF_MODEL });
    tid = r.thread.id; threads[conv] = tid; loaded.add(tid);
    fs.writeFileSync(THREADS, JSON.stringify(threads, null, 2));
  }
  return tid;
}

async function run(job) {
  try {
    job.isNew = !threads[job.conv];
    const chosen = job.approval ?? settings[`gw:${job.via}`]?.approval ?? (job.via ? 'on-request' : 'never');
    const policy = chosen === 'auto' ? 'on-request' : chosen, reviewer = chosen === 'auto' ? 'auto_review' : 'user';
    const tid = await threadFor(job.conv, job.cwd, policy);
    job.t0 = Date.now(); byThread.set(tid, job);
    const started = await rpc('turn/start', { threadId: tid, input: [{ type: 'text', text: job.prompt }, ...(job.images ?? []).map(p => ({ type: 'localImage', path: p }))], model: job.model ?? settings[job.conv]?.model, cwd: job.cwd, approvalPolicy: policy, approvalsReviewer: reviewer, sandboxPolicy: (job.cwd || job.addDirs?.length || settings[`gw:${job.via}`]?.addDirs?.length) ? { type: 'workspaceWrite', writableRoots: [...new Set([job.cwd ?? CWD, ...(job.addDirs ?? []), ...(settings[`gw:${job.via}`]?.addDirs ?? [])])], networkAccess: false } : undefined, effort: job.effort ?? settings[job.conv]?.effort ?? (job.isNew ? DEF_EFFORT : undefined) });
    job.turnId = started?.turn?.id; job.threadId = tid;
  } catch (e) {
    const ev = { event: 'codex.turn.completed', reqId: job.reqId, conv: job.conv, via: job.via, status: 'failed', error: e.message, ts: new Date().toISOString() };
    fs.appendFileSync(EVENTS, JSON.stringify(ev) + '\n'); job.waiters.forEach(w => w(ev));
    const q = queues.get(job.conv); q.shift(); if (q.length) run(q[0]);
  }
}

await rpc('initialize', { clientInfo: { name: 'claude-codex-gateway', version: '0.1' } });
app.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');

try { fs.unlinkSync(SOCK); } catch {}
net.createServer(sock => {
  readline.createInterface({ input: sock }).on('line', line => {
    const m = JSON.parse(line); const reply = result => sock.end(JSON.stringify({ final: true, result }) + '\n');
    if (m.op === 'status') return reply({ cwd: CWD, defaults: { model: DEF_MODEL ?? '(codex default)', effort: DEF_EFFORT ?? '(codex default)' }, threads, busy: [...byThread.values()].map(j => ({ conv: j.conv, reqId: j.reqId, sec: (Date.now() - j.t0) / 1000 })), queued: Object.fromEntries([...queues].map(([k, v]) => [k, Math.max(0, v.length - 1)])) });
    if (m.op === 'approve') {
      const ids = m.id ? [m.id] : [...approvals.keys()].filter(k => approvals.get(k).via === m.via);
      const aid = ids[ids.length - 1]; const a = approvals.get(aid);
      if (!a) return reply({ error: 'no pending approval' });
      approvals.delete(aid);
      const ok = m.decision !== 'deny', session = m.decision === 'session';
      const result = a.method.includes('permissions')
        ? { permissions: ok ? a.params.permissions : {}, scope: session ? 'session' : 'turn' }
        : { decision: ok ? (session ? 'acceptForSession' : 'accept') : 'decline' };
      app.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: a.rpcId, result }) + '\n');
      return reply({ approvalId: aid, conv: a.conv, decision: m.decision ?? 'accept', stillPending: [...approvals.keys()].filter(k => approvals.get(k).via === m.via) });
    }
    if (m.op === 'policy') {
      if (!m.gw) return reply({ error: 'gateway name required' });
      const key = `gw:${m.gw}`, cur = settings[key] ?? {};
      if (m.policy) { cur.approval = m.policy; settings[key] = cur; fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2)); }
      return reply({ gateway: m.gw, approval: cur.approval ?? 'on-request (default for gateways)', note: cur.approval === 'auto' ? 'on-request, decided by Codex auto_review agent' : undefined });
    }
    if (m.op === 'dirs') {
      if (!m.gw) return reply({ error: 'gateway name required' });
      const key = `gw:${m.gw}`, cur = settings[key] ?? { addDirs: [] }; cur.addDirs ??= [];
      if (m.action === 'add' && !cur.addDirs.includes(m.dir)) cur.addDirs.push(m.dir);
      if (m.action === 'remove') cur.addDirs = cur.addDirs.filter(d => d !== m.dir);
      if (m.action === 'clear') cur.addDirs = [];
      settings[key] = cur; fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2));
      return reply({ gateway: m.gw, addDirs: cur.addDirs, note: m.action ? 'applies from the next request' : undefined });
    }
    if (m.op === 'cancel') {
      const running = [...byThread.values()].find(j => j.conv === m.target || j.reqId === m.target);
      const conv = running?.conv ?? [...queues.values()].flat().find(j => j.reqId === m.target)?.conv ?? m.target;
      const q = queues.get(conv) ?? [];
      const dropped = q.splice(running ? 1 : 0).filter(j => !running || j !== running);   // queued (not yet started) requests
      for (const j of dropped) { const ev = { event: 'codex.turn.completed', reqId: j.reqId, conv: j.conv, via: j.via, status: 'cancelled', ts: new Date().toISOString() };
        fs.appendFileSync(EVENTS, JSON.stringify(ev) + '\n'); j.waiters.forEach(w => w(ev)); }
      if (!running) return reply({ conv, interrupted: null, droppedQueued: dropped.map(j => j.reqId), note: dropped.length ? undefined : 'nothing running' });
      if (!running.turnId) return reply({ error: 'turn is still starting; retry in a moment' });
      // turn/completed (status "interrupted") then arrives and is logged like any other finished turn
      return rpc('turn/interrupt', { threadId: running.threadId, turnId: running.turnId })
        .then(() => reply({ conv, interrupted: running.reqId, droppedQueued: dropped.map(j => j.reqId) }), e => reply({ error: e.message }));
    }
    if (m.op === 'set') {
      const cur = settings[m.conv] ?? {};
      for (const k of ['model', 'effort']) if (m[k] !== undefined) { if (m[k] === '-') delete cur[k]; else cur[k] = m[k]; }
      settings[m.conv] = cur; fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2));
      return reply({ conv: m.conv, settings: cur, note: 'applies from the next request' });
    }
    if (m.op === 'info') {
      const tid = threads[m.conv]; const ctx = tid ? lastTurnContext(tid) : null;
      return modelInfo(ctx?.model ?? settings[m.conv]?.model ?? DEF_MODEL).then(mi => reply({
        conv: m.conv, threadId: tid ?? null,
        lastTurn: ctx ? { model: ctx.model, effort: ctx.effort ?? `${mi?.defaultReasoningEffort} (model default)`, cwd: ctx.cwd, sandbox: ctx.sandbox_policy?.type, approval: ctx.approval_policy } : 'no turns yet',
        nextTurn: { model: settings[m.conv]?.model ?? ctx?.model ?? DEF_MODEL ?? mi?.id, effort: settings[m.conv]?.effort ?? ctx?.effort ?? DEF_EFFORT ?? `${mi?.defaultReasoningEffort} (model default)` },
        available: modelCache.map(x => x.id) }), e => reply({ error: e.message }));
    }
    if (m.op === 'reset') {
      const tid = threads[m.conv]; if (!tid) return reply({ conv: m.conv, reset: false, note: 'no thread' });
      if (byThread.has(tid)) return reply({ error: 'turn in progress' });
      delete threads[m.conv]; fs.writeFileSync(THREADS, JSON.stringify(threads, null, 2));
      if (loaded.has(tid)) { loaded.delete(tid); rpc('thread/unsubscribe', { threadId: tid }).catch(() => {}); }
      return reply({ conv: m.conv, reset: true, previousThreadId: tid });
    }
    if (m.op === 'release') {
      const tid = threads[m.conv]; if (!tid) return reply({ error: 'unknown conv' });
      if (byThread.has(tid)) return reply({ error: 'turn in progress' });
      return rpc('thread/unsubscribe', { threadId: tid }).then(r => { loaded.delete(tid); reply({ threadId: tid, ...r, hint: `codex resume ${tid}` }); }, e => reply({ error: e.message }));
    }
    if (m.op === 'stop') { reply({ stopping: true }); setTimeout(() => { app.kill(); process.exit(0); }, 100); return; }
    if (m.op === 'ask') {
      if (!m.conv || !m.prompt) return reply({ error: 'conv and prompt required' });
      const job = { conv: m.conv, prompt: m.prompt, images: m.images, addDirs: m.addDirs, approval: m.approval, model: m.model, cwd: m.cwd, via: m.via, effort: m.effort, reqId: `r${Date.now().toString(36)}${(++seq).toString(36)}`, waiters: [] };
      if (m.wait) job.waiters.push(ev => reply(ev));
      const q = queues.get(m.conv) || []; queues.set(m.conv, q); q.push(job);
      if (q.length === 1) run(job);
      if (!m.wait) reply({ reqId: job.reqId, conv: m.conv, queuedBehind: q.length - 1 });
      return;
    }
    reply({ error: `unknown op '${m.op}' (bridge may be older than this client: run codex-gateway stop, the next ask restarts it)` });
  });
}).listen(SOCK, () => log('gateway listening', SOCK, 'cwd', CWD, 'events', EVENTS));
