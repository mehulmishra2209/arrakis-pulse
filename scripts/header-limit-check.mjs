#!/usr/bin/env node
/**
 * Oversized Authorization header behaviour (run from the repo root).
 * Expectation, demonstrated rather than assumed: Node rejects request headers above ~16 KB with
 * "431 Request Header Fields Too Large" and closes the connection. A client that is still sending
 * a 100 KB header when the server closes can see a TCP reset (ECONNRESET) *after* the 431 was
 * written; that is the client-side symptom that showed up as status 0 in an earlier fetch-based run.
 * The server must stay healthy and never authenticate such a request.
 */
import { spawn } from 'node:child_process'; import net from 'node:net'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const PORT = 4800 + Math.floor(Math.random()*100); const OP='op-token-for-header-probe';
const proc = spawn('node',['--import','tsx','server/index.ts'],{cwd:process.cwd(),env:{...process.env,NODE_ENV:'production',PORT:String(PORT),ARRAKIS_PERSIST:'false',ARRAKIS_AUTOSTART:'false',ARRAKIS_DATA_DIR:fs.mkdtempSync(path.join(os.tmpdir(),'ap-hdr-')),ARRAKIS_OPERATOR_TOKEN:OP,ARRAKIS_ADMIN_TOKEN:'admin-token-for-header-probe',ARRAKIS_LEDGER_SECRET:'ledger-secret-for-header-probe-0123456789'},stdio:'ignore'});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
for(let i=0;i<60;i++){try{if((await fetch(`http://127.0.0.1:${PORT}/api/health`)).ok)break}catch{await sleep(300)}}
const raw=(size)=>new Promise(res=>{const s=net.connect(PORT,'127.0.0.1');let buf='';let err='';s.on('data',d=>buf+=d);s.on('error',e=>err=e.code);s.on('close',()=>res({size,status:(/^HTTP\/1.1 (\d+)/.exec(buf)||[])[1]||null,err,body:buf.slice(0,160).replace(/\r?\n/g,' | ')}));
 s.write(`GET /api/state HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${'A'.repeat(size)}\r\nConnection: close\r\n\r\n`);setTimeout(()=>s.destroy(),4000)});
let fails=0; const chk=(l,c,d)=>{console.log((c?'PASS ':'FAIL ')+l+(d?'  '+d:''));if(!c)fails++;};
for(const n of [1000,8000,16000]){const r=await raw(n);chk(`${n}-byte bearer token -> 401 (not authenticated)`,r.status==='401',`status=${r.status}`);}
for(const n of [17000,100000]){const r=await raw(n);chk(`${n}-byte bearer token -> 431 and connection closed`,r.status==='431',`status=${r.status} tcp=${r.err||'clean'}`);}
// via fetch (undici)
for(const n of [17000,100000]){let v;try{const r=await fetch(`http://127.0.0.1:${PORT}/api/state`,{headers:{Authorization:'Bearer '+'A'.repeat(n)}});v=r.status}catch(e){v='reset:'+(e.cause?.code||e.message)}chk(`fetch with ${n}-byte header is never authenticated (431 or reset)`,v===431||String(v).startsWith('reset'),String(v));}
const h=await fetch(`http://127.0.0.1:${PORT}/api/health`);chk('server healthy afterwards',h.status===200,String(h.status));
const ok=await fetch(`http://127.0.0.1:${PORT}/api/state`,{headers:{Authorization:'Bearer '+OP}});chk('valid token still works afterwards',ok.status===200,String(ok.status));
proc.kill();process.exit(fails?1:0);
