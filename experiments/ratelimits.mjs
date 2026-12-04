import {spawn} from 'node:child_process'; import rl from 'node:readline';
const p=spawn('codex',['app-server'],{stdio:['pipe','pipe','ignore']}); let i=0;
const send=(m,pa)=>p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++i,method:m,params:pa})+'\n');
rl.createInterface({input:p.stdout}).on('line',l=>{const m=JSON.parse(l); if(m.id===2){console.log(JSON.stringify(m.result??m.error).slice(0,700)); p.kill();}});
send('initialize',{clientInfo:{name:'rl',version:'0'}}); p.stdin.write('{"jsonrpc":"2.0","method":"initialized","params":{}}\n'); send('account/rateLimits/read',{});
