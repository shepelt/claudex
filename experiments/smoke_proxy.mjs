import { spawn } from 'node:child_process';
import readline from 'node:readline';
const p = spawn('codex', ['app-server','proxy'], { stdio: ['pipe','pipe','inherit'] });
const rl = readline.createInterface({ input: p.stdout });
let id = 0; const pending = new Map();
const req = (method, params) => new Promise(r => { const i=++id; pending.set(i,r); p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:i,method,params})+'\n'); });
const notif = (method, params) => p.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params})+'\n');
let onTurnDone;
rl.on('line', l => { const m = JSON.parse(l);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.id && m.method) { console.log('SERVER REQUEST', m.method); return; }
  if (m.method && !m.method.includes('delta')) console.log('  <-', m.method, m.method==='item/completed' ? JSON.stringify(m.params.item).slice(0,200) : '');
  if (m.method === 'turn/completed') onTurnDone?.(m.params);
});
const t0=Date.now();
console.log(JSON.stringify(await req('initialize', {clientInfo:{name:'poc',version:'0.1'}})).slice(0,300));
notif('initialized', {});
const ts = await req('thread/start', {cwd: process.cwd()+'/workspace', approvalPolicy:'never', sandbox:'workspace-write'});
console.log('thread', JSON.stringify(ts).slice(0,300));
const tid = ts.result.thread.id;
for (const q of ['Reply with exactly: PONG-1', 'What did you reply last time? Answer in one line.']) {
  const done = new Promise(r => onTurnDone = r); const s=Date.now();
  const tr = await req('turn/start', {threadId: tid, input:[{type:'text', text:q}]});
  console.log('turn/start resp', JSON.stringify(tr).slice(0,200));
  const d = await done; console.log('TURN DONE', d.turn.status, (Date.now()-s)+'ms');
}
p.kill();
