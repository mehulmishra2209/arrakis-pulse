#!/usr/bin/env node
/**
 * Runtime evidence for the SECURITY and LEDGER engine hardening. Starts the REAL server process (several times) and checks, over HTTP and
 * on disk: authentication, admin-only reset, the rejection monitor, secret hygiene, signed state files (tamper, rollback, legacy
 * migration), the persisted verified snapshot, and trusted-proxy behaviour.
 *   node scripts/security-runtime-check.mjs        (exit 1 on any failure)
 * Replay protection is NOT claimed: one check below demonstrates that an identical request is accepted again.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OP = 'op-token-security-runtime-check';
const ADMIN = 'admin-token-security-runtime';
const SECRET = 'ledger-secret-security-runtime-0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0, total = 0;
const check = (name, ok, extra = '') => { total++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) failures++; };

async function launch(extraEnv = {}, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-sec-rt-'))) {
  const port = 5600 + Math.floor(Math.random() * 300);
  const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_PERSIST: 'true', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '1000000',
    ARRAKIS_DATA_DIR: dataDir, ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: ADMIN, ARRAKIS_LEDGER_SECRET: SECRET, ...extraEnv };
  const proc = spawn('node', ['--import', 'tsx', 'server/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; proc.stdout.on('data', (d) => (out += d)); proc.stderr.on('data', (d) => (out += d));
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body, token = OP, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: r.status, json, text };
  };
  let up = false;
  for (let i = 0; i < 80 && !up; i++) { try { up = (await fetch(base + '/api/health')).ok; } catch { /* retry */ } if (!up) await sleep(250); }
  const stop = () => new Promise((res) => { if (proc.exitCode !== null) return res(proc.exitCode); proc.once('exit', (c) => res(c)); proc.kill('SIGTERM'); setTimeout(() => proc.kill('SIGKILL'), 5000); });
  return { up, call, stop, dataDir, output: () => out, port };
}

// ---------------------------------------------------------------- run 1: auth, monitor, reset, secret hygiene, persistence
const a = await launch();
check('server starts', a.up);
if (!a.up) { console.log(a.output().slice(-1500)); process.exit(1); }
const step = async (n) => { for (let i = 0; i < n; i++) await a.call('POST', '/api/sim/step'); };

check('no token -> 401, wrong token -> 401 on a mutating route', (await a.call('POST', '/api/sim/pause', undefined, null)).status === 401 && (await a.call('POST', '/api/sim/pause', undefined, 'bad-token-bad-token')).status === 401);
const op403 = await a.call('POST', '/api/sim/reset', undefined, OP);
check('operator cannot reset (403); admin can', op403.status === 403 && (await a.call('POST', '/api/sim/reset', undefined, ADMIN)).status === 200);
check('malformed JSON -> 400, oversize body -> 413', (await a.call('POST', '/api/sim/speed', undefined, OP, {}).then(() => fetch(`http://127.0.0.1:${a.port}/api/sim/speed`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OP}` }, body: '{"x":' }))).status === 400
  && (await fetch(`http://127.0.0.1:${a.port}/api/sim/speed`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OP}` }, body: JSON.stringify({ p: 'x'.repeat(70000) }) })).status === 413);

const rej = await a.call('GET', '/api/security/rejections', undefined, OP);
check('rejections endpoint is available to operators and lists the rejected calls above', rej.status === 200 && rej.json.total >= 5 && rej.json.recent.length >= 5, `total=${rej.json?.total}`);
check('rejections endpoint refuses anonymous and wrong-token callers', (await a.call('GET', '/api/security/rejections', undefined, null)).status === 401 && (await a.call('GET', '/api/security/rejections', undefined, 'nope-nope-nope-nope')).status === 401);
check('the rejection report contains no token, secret or raw address', ![OP, ADMIN, SECRET, 'bad-token-bad-token', '127.0.0.1'].some((x) => rej.text.includes(x)));
check('no secret appears in the server log', ![OP, ADMIN, SECRET].some((x) => a.output().includes(x)));
const st = await a.call('GET', '/api/state', undefined, null);
check('no secret appears in the public state', ![OP, ADMIN, SECRET].some((x) => st.text.includes(x)));

const sp1 = await a.call('POST', '/api/sim/speed', { speedMultiplier: 2 }), sp2 = await a.call('POST', '/api/sim/speed', { speedMultiplier: 2 });
check('REPLAY (limitation, not protection): an identical captured request is accepted a second time', sp1.status === 200 && sp2.status === 200);

await step(60);
await sleep(2200); // the server persists 1.5 s after a change
const files = fs.readdirSync(a.dataDir);
check('state.json, state.counter and ledger.verified.json are written', ['state.json', 'state.counter', 'ledger.verified.json'].every((f) => files.includes(f)), files.join(','));
const modeOk = ['state.json', 'state.counter', 'ledger.verified.json'].every((f) => (fs.statSync(path.join(a.dataDir, f)).mode & 0o077) === 0);
check('state files are mode 0600', modeOk);
const env1 = JSON.parse(fs.readFileSync(path.join(a.dataDir, 'state.json'), 'utf8'));
check('state.json is a signed envelope (mac + stateSha256 + seq)', typeof env1.mac === 'string' && env1.mac.length === 64 && typeof env1.stateSha256 === 'string' && Number.isInteger(env1.seq));
await a.stop();

// ---------------------------------------------------------------- run 2: clean restart
const dir = a.dataDir;
const saved = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
const savedCounter = fs.readFileSync(path.join(dir, 'state.counter'), 'utf8');
const b = await launch({}, dir);
const sb = await b.call('GET', '/api/state', undefined, null);
check('clean restart loads the signed state (tick preserved, chain intact)', b.up && sb.json.clock.tick >= 60 && sb.json.audit.chainIntact === true, `tick=${sb.json?.clock?.tick}`);
await b.call('POST', '/api/sim/step'); await b.call('POST', '/api/sim/step');
await b.stop();

// ---------------------------------------------------------------- run 3: tampered file is refused
const tamp = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
tamp.state.transactions[2].quantityKg += 777;
fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(tamp));
const c = await launch({}, dir);
const sc = await c.call('GET', '/api/state', undefined, null);
check('an edited state file is refused: server starts from baseline with a CRITICAL alert', c.up && sc.json.clock.tick === 0 && sc.json.alerts.some((x) => x.key === 'state-file-signature-invalid' && x.severity === 'CRITICAL'));
check('the refused file is kept for forensics', fs.readdirSync(dir).some((f) => f.startsWith('state.json.rejected-')));
await c.stop();

// ---------------------------------------------------------------- run 4: rollback (older valid state.json, newer counter)
fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
const d1 = await launch({}, dir);
for (let i = 0; i < 5; i++) await d1.call('POST', '/api/sim/step');
await d1.stop();
const oldState = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
const d2 = await launch({}, dir);
for (let i = 0; i < 5; i++) await d2.call('POST', '/api/sim/step');
await d2.stop();
fs.writeFileSync(path.join(dir, 'state.json'), oldState);
const d3 = await launch({}, dir);
const sd = await d3.call('GET', '/api/state', undefined, null);
check('ROLLBACK: a validly signed OLDER state.json beside a newer counter is refused', d3.up && sd.json.clock.tick === 0 && sd.json.alerts.some((x) => x.key === 'state-file-rollback-detected'));
await d3.stop();

// ---------------------------------------------------------------- run 5: legacy unsigned file
fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
const e1 = await launch({}, dir);
for (let i = 0; i < 5; i++) await e1.call('POST', '/api/sim/step');
await e1.stop();
const env = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const legacy = JSON.stringify({ schemaVersion: env.schemaVersion, savedAt: env.savedAt, state: env.state });
fs.writeFileSync(path.join(dir, 'state.json'), legacy); fs.rmSync(path.join(dir, 'state.counter'));
const e2 = await launch({}, dir);
const se = await e2.call('GET', '/api/state', undefined, null);
check('an unsigned legacy state file is NOT trusted: refused with an alert', e2.up && se.json.clock.tick === 0 && se.json.alerts.some((x) => x.key === 'state-file-unsigned-rejected'));
await e2.stop();
fs.writeFileSync(path.join(dir, 'state.json'), legacy); fs.rmSync(path.join(dir, 'state.counter'), { force: true });
const mig = await new Promise((res) => { const p = spawn('node', ['--import', 'tsx', 'scripts/state-sign.ts'], { env: { ...process.env, ARRAKIS_DATA_DIR: dir, ARRAKIS_LEDGER_SECRET: SECRET, ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: ADMIN, NODE_ENV: 'production' }, stdio: 'pipe' }); let o = ''; p.stdout.on('data', (d) => (o += d)); p.stderr.on('data', (d) => (o += d)); p.on('exit', (c2) => res({ code: c2, out: o })); });
check('npm run state:sign migrates it once', mig.code === 0, mig.out.trim().slice(0, 100));
const e3 = await launch({}, dir);
const sf = await e3.call('GET', '/api/state', undefined, null);
check('after migration the signed state loads', e3.up && sf.json.clock.tick === 5, `tick=${sf.json?.clock?.tick}`);
await e3.stop();

// ---------------------------------------------------------------- run 6/7: trusted proxy
const limited = { ARRAKIS_RATE_LIMIT: '4', ARRAKIS_PERSIST: 'false' };
const f = await launch(limited);
const codes = []; for (let i = 0; i < 7; i++) codes.push((await f.call('POST', '/api/sim/pause', undefined, OP, { 'X-Forwarded-For': `203.0.113.${i + 1}` })).status);
check('proxy trust OFF (default): spoofed X-Forwarded-For does not evade the rate limit', codes.filter((x) => x === 429).length === 3, codes.join(','));
const rj = await f.call('GET', '/api/security/rejections');
check('429s are recorded and raise a WARNING', rj.json.byStatus['429'] === 3 && rj.json.warnings.some((w) => w.kind === 'rate-limited'));
await f.stop();
const g = await launch({ ...limited, ARRAKIS_TRUST_PROXY: '1' });
const ga = [], gb = [];
for (let i = 0; i < 6; i++) ga.push((await g.call('POST', '/api/sim/pause', undefined, OP, { 'X-Forwarded-For': '198.51.100.1' })).status);
for (let i = 0; i < 3; i++) gb.push((await g.call('POST', '/api/sim/pause', undefined, OP, { 'X-Forwarded-For': '198.51.100.2' })).status);
check('ARRAKIS_TRUST_PROXY=1: clients behind the proxy are limited separately', ga.filter((x) => x === 429).length === 2 && gb.every((x) => x === 200), `${ga.join(',')} | ${gb.join(',')}`);
await g.stop();
const h = await launch({ ARRAKIS_TRUST_PROXY: 'true', ARRAKIS_PERSIST: 'false' });
check('ARRAKIS_TRUST_PROXY=true is refused at start-up (it would trust any spoofed header)', !h.up && /TRUST_PROXY/i.test(h.output()));
await h.stop();

console.log(`\n${failures ? `${failures} of ${total} checks FAILED` : `All ${total} security runtime checks passed`}`);
if (failures) console.log(a.output().slice(-600));
process.exit(failures ? 1 : 0);
