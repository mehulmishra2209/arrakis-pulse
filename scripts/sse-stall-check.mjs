#!/usr/bin/env node
/**
 * Stalled-viewer check for /api/stream.
 *
 * Opens N raw TCP clients that send a valid stream request and then stop reading, while the
 * simulation runs at 4x. Measures server RSS (/proc/<pid>/status) before and after, and checks
 * that a healthy viewer keeps receiving frames throughout.
 *
 *   node scripts/sse-stall-check.mjs            # default: 5 stalled viewers, 40 s
 *   STALL_SECS=20 STALLED=5 node scripts/sse-stall-check.mjs
 *
 * Exit code 0 = RSS growth within budget and healthy viewer unaffected.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const STALLED = Number(process.env.STALLED ?? 5);
const SECS = Number(process.env.STALL_SECS ?? 40);
const BUDGET_MB = Number(process.env.BUDGET_MB ?? 60);
const PORT = 4300 + Math.floor(Math.random() * 400);
const OP = 'op-token-for-stall-check';
const env = {
  ...process.env, NODE_ENV: 'production', PORT: String(PORT), ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false',
  ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '1000000', ARRAKIS_MAX_STREAMS: '50', ARRAKIS_SSE_STALL_MS: process.env.ARRAKIS_SSE_STALL_MS ?? '15000',
  ARRAKIS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-stall-')),
  ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: 'admin-token-for-stall-check', ARRAKIS_LEDGER_SECRET: 'ledger-secret-for-stall-check-0123456789',
};
const proc = spawn('node', ['--import', 'tsx', 'server/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: process.cwd() });
let out = ''; proc.stdout.on('data', (d) => (out += d)); proc.stderr.on('data', (d) => (out += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rssMb = () => Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${proc.pid}/status`, 'utf8'))[1]) / 1024;
const api = (p, body) => fetch(`http://127.0.0.1:${PORT}${p}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${OP}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

let ok = false;
for (let i = 0; i < 60 && !ok; i++) { try { ok = (await api('/api/health')).ok; } catch { await sleep(500); } }
if (!ok) { console.error('server did not start\n' + out); proc.kill(); process.exit(2); }

await api('/api/sim/speed', { speedMultiplier: 4 }); await api('/api/sim/start', {});
await sleep(2000);
const base = rssMb();

const stalled = [];
for (let i = 0; i < STALLED; i++) {
  const s = net.connect(PORT, '127.0.0.1');
  s.write(`GET /api/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${OP}\r\nAccept: text/event-stream\r\n\r\n`);
  s.pause(); s.closedFlag = false; s.on('error', () => {}); s.on('close', () => (s.closedFlag = true)); stalled.push(s);
}
// A healthy viewer that reads normally.
let healthyFrames = 0; const ac = new AbortController();
(async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/stream`, { headers: { Authorization: `Bearer ${OP}` }, signal: ac.signal });
  const rd = r.body.getReader(); const dec = new TextDecoder();
  for (;;) { const { done, value } = await rd.read(); if (done) break; healthyFrames += (dec.decode(value).match(/event: snapshot/g) ?? []).length; }
})().catch(() => {});

const samples = [];
for (let t = 0; t < SECS; t += 5) { await sleep(5000); samples.push(Math.round(rssMb())); }
const peak = Math.max(...samples); const growth = peak - base;
const f1 = healthyFrames; await sleep(3000); const healthyAlive = healthyFrames > f1;
const sc = (await (await api('/api/health')).json());
console.log(JSON.stringify({ stalledViewers: STALLED, seconds: SECS, baseRssMb: Math.round(base), samplesMb: samples, peakGrowthMb: Math.round(growth), healthyFrames, healthyStillReceiving: healthyAlive, health: sc.ok ?? sc }, null, 0));
// Resume the stalled sockets: a viewer the server dropped sees the connection end.
stalled.forEach((x) => x.resume()); await sleep(3000);
const dropped = stalled.filter((x) => x.closedFlag).length;
console.log(JSON.stringify({ stalledViewersDroppedByServer: dropped }));
const pass = growth <= BUDGET_MB && healthyAlive && dropped === STALLED;
console.log(pass ? `PASS: growth ${Math.round(growth)} MB <= ${BUDGET_MB} MB budget; healthy viewer unaffected; ${dropped}/${STALLED} stalled viewers dropped` : `FAIL: growth ${Math.round(growth)} MB (budget ${BUDGET_MB} MB), healthy alive=${healthyAlive}, dropped=${dropped}/${STALLED}`);
ac.abort(); stalled.forEach((s) => s.destroy()); proc.kill('SIGTERM'); await sleep(500);
process.exit(pass ? 0 : 1);
