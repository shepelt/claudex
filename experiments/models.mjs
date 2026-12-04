// List Codex models available to the logged-in account (app-server model/list)
import {spawn} from 'node:child_process'; import rl from 'node:readline';
const p=spawn('codex',['app-server'],{stdio:['pipe','pipe','ignore']}); let i=0;
const send=(m,pa)=>p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++i,method:m,params:pa})+'\n');
rl.createInterface({input:p.stdout}).on('line',l=>{const m=JSON.parse(l); if(m.id===2){const ms=m.result?.data??m.result?.models??m.result; for(const x of (Array.isArray(ms)?ms:[])) console.log([x.id??x.model, x.isDefault?'(default)':'', (x.supportedReasoningEfforts||[]).map(e=>e.reasoningEffort??e).join('/'), x.displayName??''].join('  ')); if(!Array.isArray(ms)) console.log(JSON.stringify(m.result??m.error).slice(0,1500)); p.kill();}});
send('initialize',{clientInfo:{name:'models',version:'0'}}); p.stdin.write('{"jsonrpc":"2.0","method":"initialized","params":{}}\n'); send('model/list',{});
