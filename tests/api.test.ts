import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app';
import { loadConfig, loadDotEnv } from '../server/config';
import type { ServerConfig } from '../server/config';
import { SimulationRuntime } from '../server/runtime';

const OP = 'operator-token-123456';
const ADMIN = 'admin-token-1234567';
const SECRET = 'api-ledger-secret-0123456789';

function cfg(over: Record<string, string> = {}, root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-'))): ServerConfig {
  return loadConfig(
    {
      ARRAKIS_LEDGER_SECRET: SECRET,
      ARRAKIS_OPERATOR_TOKEN: OP,
      ARRAKIS_ADMIN_TOKEN: ADMIN,
      ARRAKIS_PERSIST: 'false',
      ARRAKIS_AUTOSTART: 'false',
      ARRAKIS_DATA_DIR: path.join(root, 'data'),
      ...over,
    } as NodeJS.ProcessEnv,
    root,
  );
}

let server: Server;
let runtime: SimulationRuntime;
let base: string;

async function boot(config = cfg()) {
  runtime = new SimulationRuntime(config);
  const app = createApp(config, runtime);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const call = async (method: string, url: string, body?: unknown, token?: string, headers: Record<string, string> = {}) => {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
};

beforeEach(async () => { await boot(); });
afterEach(async () => {
  runtime.stop();
  await new Promise((r) => server.close(r));
});

describe('API: reads and envelopes', () => {
  it('health and state are readable without a token when public read is on', async () => {
    const h = await call('GET', '/api/health');
    expect(h.status).toBe(200);
    expect(h.json).toMatchObject({ ok: true, running: false, speed: 1, scenario: 'nominal' });
    const s = await call('GET', '/api/state');
    expect(s.json.zones).toHaveLength(5);
    expect(s.json.fleet.units).toHaveLength(4);
  });

  it('mutations return a consistent {ok, result, state} envelope reflecting the change', async () => {
    const r = await call('POST', '/api/sim/speed', { speedMultiplier: 4 }, OP);
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(r.json.state.speedMultiplier).toBe(4);
    expect((await call('GET', '/api/state')).json.speedMultiplier).toBe(4);
  });

  it('errors use one structure for validation, auth, 404 and bad JSON', async () => {
    const bad = await call('POST', '/api/sim/scenario', { scenario: 'apocalypse' }, OP);
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    expect((await call('GET', '/api/nope')).json.error.code).toBe('NOT_FOUND');
    const badJson = await fetch(base + '/api/sim/speed', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${OP}` }, body: '{oops' });
    expect(badJson.status).toBe(400);
    expect((await badJson.json()).error.code).toBe('BAD_JSON');
  });

  it('paginates the ledger and reports the audit', async () => {
    const r = await call('GET', '/api/security/ledger?offset=2&limit=3');
    expect(r.json.transactions).toHaveLength(3);
    expect(r.json.transactions[0].index).toBe(2);
    expect(r.json.total).toBeGreaterThanOrEqual(8);
    expect(r.json.audit.chainIntact).toBe(true);
    expect((await call('GET', '/api/security/ledger?limit=9999')).status).toBe(400);
  });
});

describe('API: authentication & authorisation', () => {
  it('rejects unauthenticated, invalid-token and under-privileged mutations', async () => {
    expect((await call('POST', '/api/sim/start')).status).toBe(401);
    expect((await call('POST', '/api/sim/start', undefined, 'wrong-token-value')).json.error.code).toBe('INVALID_TOKEN');
    expect((await call('POST', '/api/security/inject', { kind: 'tamper' }, OP)).status).toBe(403);
    expect((await call('POST', '/api/security/inject', { kind: 'tamper' }, ADMIN)).status).toBe(200);
    expect(runtime.sim.state.audit.chainIntact).toBe(false);
  });

  it('every mutating route requires at least operator', async () => {
    const routes: Array<[string, string, unknown]> = [
      ['POST', '/api/sim/start', {}], ['POST', '/api/sim/pause', {}], ['POST', '/api/sim/reset', {}],
      ['POST', '/api/sim/speed', { speedMultiplier: 2 }], ['POST', '/api/sim/scenario', { scenario: 'drought' }],
      ['POST', '/api/spice/apply', {}], ['POST', '/api/spice/autopilot', { enabled: true }],
      ['POST', '/api/sandworm/thumper', {}], ['POST', '/api/sandworm/recall', { recall: true }],
      ['POST', '/api/zones/zone-alpha/lock', { locked: true }], ['POST', '/api/water/policy', {}],
      ['POST', '/api/water/override', { mode: null }], ['POST', '/api/security/audit', {}],
      ['POST', '/api/fleet/recalculate', {}], ['POST', '/api/fleet/prefs', {}],
      ['POST', '/api/fleet/fleet-h1/command', { command: 'HOLD' }],
      ['POST', '/api/pathfinding/terrain', { cells: [{ x: 1, y: 1, terrain: 'rock_outcrop' }] }],
      ['POST', '/api/pathfinding/terrain/reset', {}], ['POST', '/api/terrain-source', { mode: 'SIMULATED' }], ['POST', '/api/alerts/ack-all', {}],
    ];
    for (const [m, u, b] of routes) {
      const r = await call(m, u, b);
      expect(r.status, `${m} ${u}`).toBe(401);
    }
  });

  it('with ARRAKIS_PUBLIC_READ=false even reads need a token', async () => {
    runtime.stop(); await new Promise((r) => server.close(r));
    await boot(cfg({ ARRAKIS_PUBLIC_READ: 'false', ARRAKIS_VIEWER_TOKEN: 'viewer-token-123456' }));
    expect((await call('GET', '/api/state')).status).toBe(401);
    expect((await call('GET', '/api/state', undefined, 'viewer-token-123456')).status).toBe(200);
    expect((await call('POST', '/api/sim/start', {}, 'viewer-token-123456')).status).toBe(403);
    expect((await call('GET', '/api/health')).status).toBe(200);
  });

  it('never leaks the signing secret or tokens in any response body', async () => {
    await call('POST', '/api/sim/start', {}, OP);
    runtime.sim.tick();
    for (const u of ['/api/state', '/api/health', '/api/whoami', '/api/security/ledger?limit=200', '/api/pathfinding/grid']) {
      const r = await call('GET', u);
      for (const secret of [SECRET, OP, ADMIN]) expect(r.text.includes(secret), `${u} leaked`).toBe(false);
    }
    const err = await call('POST', '/api/sim/speed', { speedMultiplier: 9 }, OP);
    expect(err.text.includes(SECRET)).toBe(false);
  });

  it('whoami reports the caller role', async () => {
    expect((await call('GET', '/api/whoami')).json.role).toBe('viewer');
    expect((await call('GET', '/api/whoami', undefined, OP)).json.role).toBe('operator');
    expect((await call('GET', '/api/whoami', undefined, ADMIN)).json.role).toBe('admin');
  });
});

describe('API: CORS, headers, limits', () => {
  it('allows listed origins only', async () => {
    const ok = await call('GET', '/api/health', undefined, undefined, { Origin: 'http://localhost:5173' });
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    const bad = await call('GET', '/api/health', undefined, undefined, { Origin: 'https://evil.example' });
    expect(bad.status).toBe(403);
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();
    const pre = await fetch(base + '/api/sim/start', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('always allows the server\'s own origin (any host/port) but not a foreign page, even with a spoofed Host', async () => {
    const own = await call('POST', '/api/sim/pause', {}, OP, { Origin: base });
    expect(own.status).toBe(200);
    expect((await call('GET', '/api/state', undefined, undefined, { Origin: base })).status).toBe(200);
    const foreign = await call('POST', '/api/sim/pause', {}, OP, { Origin: 'https://evil.example' });
    expect(foreign.status).toBe(403);
    // Same host name, different port => different origin => must not match our Host.
    const sibling = await call('POST', '/api/sim/pause', {}, OP, { Origin: base.replace(/:\d+$/, ':1') });
    expect(sibling.status).toBe(403);
  });

  it('sets hardening headers and does not advertise Express', async () => {
    const r = await call('GET', '/api/health');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(r.headers.get('x-powered-by')).toBeNull();
  });

  it('rate-limits mutating requests', async () => {
    runtime.stop(); await new Promise((r) => server.close(r));
    await boot(cfg({ ARRAKIS_RATE_LIMIT: '5' }));
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await call('POST', '/api/sim/pause', {}, OP)).status);
    expect(codes.slice(0, 5).every((c) => c === 200)).toBe(true);
    expect(codes.slice(5).every((c) => c === 429)).toBe(true);
    expect((await call('GET', '/api/health')).status).toBe(200);
  });

  it('caps concurrent live streams', async () => {
    runtime.stop(); await new Promise((r) => server.close(r));
    await boot(cfg({ ARRAKIS_MAX_STREAMS: '2' }));
    const ctrls = [new AbortController(), new AbortController()];
    for (const c of ctrls) { const r = await fetch(base + '/api/stream', { signal: c.signal }); expect(r.status).toBe(200); }
    const third = await fetch(base + '/api/stream');
    expect(third.status).toBe(503);
    expect((await third.json()).error.code).toBe('TOO_MANY_STREAMS');
    ctrls.forEach((c) => c.abort());
  });

  it('rejects oversized bodies', async () => {
    const r = await call('POST', '/api/sim/scenario', { scenario: 'nominal', pad: 'x'.repeat(70_000) }, OP);
    expect(r.status).toBe(413);
  });
});

describe('API: control and domain endpoints change real state', () => {
  it('start / pause / resume / step / reset', async () => {
    expect((await call('POST', '/api/sim/start', {}, OP)).json.state.running).toBe(true);
    expect((await call('POST', '/api/sim/step', {}, OP)).status).toBe(409);
    expect((await call('POST', '/api/sim/pause', {}, OP)).json.state.running).toBe(false);
    const stepped = await call('POST', '/api/sim/step', {}, OP);
    expect(stepped.json.state.clock.tick).toBe(1);
    expect((await call('POST', '/api/sim/resume', {}, OP)).json.state.running).toBe(true);
    // Contract change (security phase): reset is admin-only because it discards the ledger chain, the event log and the saved state.
    const denied = await call('POST', '/api/sim/reset', {}, OP);
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('FORBIDDEN');
    expect(runtime.sim.state.clock.tick).toBe(1);
    const reset = await call('POST', '/api/sim/reset', {}, ADMIN);
    expect(reset.json.state.clock.tick).toBe(0);
    expect(reset.json.state.running).toBe(false);
  });

  it('scenario, water, hazard, fleet, terrain and alert endpoints drive their engines', async () => {
    let r = await call('POST', '/api/sim/scenario', { scenario: 'coriolis_storm', config: { stormIntensity: 0.4 } }, OP);
    expect(r.json.state.scenario).toBe('coriolis_storm');
    expect(r.json.state.scenarioConfig.stormIntensity).toBe(0.4);

    r = await call('POST', '/api/water/override', { mode: 'CONSERVE' }, OP);
    expect(r.json.state.water.allocation.mode).toBe('CONSERVE');
    r = await call('POST', '/api/water/policy', { rationLevelPct: 80 }, OP);
    expect(r.json.state.water.policy.rationLevelPct).toBe(80);
    expect((await call('POST', '/api/water/policy', { rationLevelPct: 500 }, OP)).status).toBe(400);

    r = await call('POST', '/api/zones/zone-gamma/lock', { locked: true }, OP);
    expect(r.json.state.zones.find((z: any) => z.id === 'zone-gamma').status).toBe('HAZARD_LOCK');
    expect((await call('POST', '/api/zones/zone-nope/lock', { locked: true }, OP)).status).toBe(404);

    r = await call('POST', '/api/sandworm/thumper', { active: true, location: { x: 90, y: 10 } }, OP);
    expect(r.json.state.sandworm.thumperActive).toBe(true);
    r = await call('POST', '/api/sandworm/recall', { recall: true }, OP);
    expect(r.json.state.harvesters.every((h: any) => h.state === 'IDLE')).toBe(true);

    r = await call('POST', '/api/spice/autopilot', { enabled: true }, OP);
    expect(r.json.state.autopilot).toBe(true);
    r = await call('POST', '/api/spice/apply', { totalHarvesters: 11 }, OP);
    expect(r.json.state.optimizationConfig.totalHarvesters).toBe(11);

    r = await call('POST', '/api/pathfinding/terrain', { cells: [{ x: 3, y: 3, terrain: 'rock_outcrop' }] }, OP);
    expect(r.json.result.cellsChanged).toBeLessThanOrEqual(1);
    expect((await call('POST', '/api/pathfinding/terrain', { cells: [{ x: 99, y: 3, terrain: 'rock_outcrop' }] }, OP)).status).toBe(400);
    expect((await call('POST', '/api/pathfinding/terrain/reset', {}, OP)).status).toBe(200);

    r = await call('POST', '/api/fleet/prefs', { autoDispatch: false, wormRiskWeight: 3 }, OP);
    expect(r.json.state.fleet.autoDispatch).toBe(false);
    expect((await call('POST', '/api/fleet/ghost/command', { command: 'HOLD' }, OP)).status).toBe(409);
    r = await call('POST', '/api/fleet/fleet-h1/command', { command: 'HOLD' }, OP);
    expect(r.json.state.fleet.units[0].operatorHold).toBe(true);

    const solve = await call('POST', '/api/pathfinding/solve', { start: { x: 2, y: 8 }, goal: { x: 19, y: 6 } });
    expect(solve.json.result.found).toBe(true);
    expect((await call('POST', '/api/pathfinding/solve', { start: { x: -1, y: 8 }, goal: { x: 19, y: 6 } })).status).toBe(400);

    const opt = await call('POST', '/api/spice/optimize', { totalHarvesters: 6 });
    expect(opt.json.result.harvestersDeployed).toBeLessThanOrEqual(6);

    const alerts = runtime.sim.state.alerts;
    expect(alerts.length).toBeGreaterThan(0);
    expect((await call('POST', '/api/alerts/ack', { alertId: alerts[0].id }, OP)).json.state.alerts.find((a: any) => a.id === alerts[0].id).acknowledged).toBe(true);
    expect((await call('POST', '/api/alerts/ack', { alertId: 'ghost' }, OP)).status).toBe(404);
    expect((await call('POST', '/api/alerts/ack-all', {}, OP)).json.result.acknowledged).toBeGreaterThanOrEqual(0);
  });

  it('operator actions are written to the ledger with the caller role', async () => {
    await call('POST', '/api/sim/scenario', { scenario: 'drought' }, OP);
    await call('POST', '/api/sim/pause', {}, ADMIN);
    const ledger = runtime.sim.state.transactions.filter((t) => t.category === 'OPERATOR_ACTION').map((t) => t.detail);
    expect(ledger.some((d) => d.includes('[operator]') && d.includes('set scenario'))).toBe(true);
    expect(ledger.some((d) => d.includes('[admin]') && d.includes('pause'))).toBe(true);
  });

  it('streams a snapshot on connect and again after a change (SSE)', async () => {
    const ctrl = new AbortController();
    const res = await fetch(base + '/api/stream', { signal: ctrl.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const read = async (needle: string) => {
      const until = Date.now() + 3000;
      while (!buf.includes(needle) && Date.now() < until) buf += dec.decode((await reader.read()).value);
    };
    await read('event: snapshot');
    expect(buf).toContain('event: snapshot');
    const first = buf.length;
    await call('POST', '/api/sim/speed', { speedMultiplier: 2 }, OP);
    while (buf.split('event: snapshot').length < 3) buf += dec.decode((await reader.read()).value);
    expect(buf.length).toBeGreaterThan(first);
    expect(buf).toContain('"speedMultiplier":2');
    ctrl.abort();
  });
});

describe('Runtime clock', () => {
  afterEach(() => vi.useRealTimers());

  it('speed changes take effect immediately and pause really stops the clock', () => {
    vi.useFakeTimers();
    const rt = new SimulationRuntime(cfg({ ARRAKIS_TICK_MS: '1000', ARRAKIS_AUTOSTART: 'true' }));
    const ticks = () => rt.sim.state.clock.tick;
    vi.advanceTimersByTime(4000);
    expect(ticks()).toBe(4);
    rt.sim.setSpeed(4);
    vi.advanceTimersByTime(4000);
    expect(ticks()).toBe(4 + 16);
    rt.sim.setSpeed(2);
    vi.advanceTimersByTime(4000);
    expect(ticks()).toBe(20 + 8);
    rt.sim.setRunning(false);
    const frozen = ticks();
    vi.advanceTimersByTime(10_000);
    expect(ticks()).toBe(frozen);
    rt.sim.setRunning(true);
    vi.advanceTimersByTime(2000);
    expect(ticks()).toBe(frozen + 4);
    rt.reset('operator');
    expect(ticks()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(ticks()).toBe(0); // reset leaves the sim paused
    rt.stop();
  });

  it('a mid-interval speed change does not wait out the old, slower timer', () => {
    vi.useFakeTimers();
    const rt = new SimulationRuntime(cfg({ ARRAKIS_TICK_MS: '1000', ARRAKIS_AUTOSTART: 'true' }));
    vi.advanceTimersByTime(900);
    rt.sim.setSpeed(4);
    vi.advanceTimersByTime(250);
    expect(rt.sim.state.clock.tick).toBe(1);
    rt.stop();
  });
});

describe('Persistence', () => {
  it('restores state across restarts and flags a tampered state file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-persist-'));
    const config = cfg({ ARRAKIS_PERSIST: 'true' }, root);
    const a = new SimulationRuntime(config);
    for (let i = 0; i < 25; i++) a.sim.tick();
    a.sim.setScenario('drought');
    a.stop();
    const file = path.join(config.dataDir, 'state.json');
    expect(fs.existsSync(file)).toBe(true);
    expect((fs.statSync(file).mode & 0o077) === 0).toBe(true);

    const b = new SimulationRuntime(config);
    expect(b.sim.state.clock.tick).toBe(25);
    expect(b.sim.state.scenario).toBe('drought');
    expect(b.sim.state.audit.chainIntact).toBe(true);
    b.stop();

    // An edited state file is REFUSED outright (signature), never loaded: the run starts from baseline with a CRITICAL alert.
    const env = JSON.parse(fs.readFileSync(file, 'utf8'));
    env.state.transactions[3].quantityKg += 500;
    fs.writeFileSync(file, JSON.stringify(env));
    const c = new SimulationRuntime(config);
    expect(c.persistenceStatus.status).toBe('signature-invalid');
    expect(c.sim.state.clock.tick).toBe(0);
    expect(c.sim.state.alerts.some((x) => x.key === 'state-file-signature-invalid' && x.severity === 'CRITICAL')).toBe(true);
    c.stop();

    // A different signing secret cannot validate a file it did not sign (same outcome, never trusted).
    fs.rmSync(file, { force: true });
    const d0 = new SimulationRuntime(config);
    for (let i = 0; i < 3; i++) d0.sim.tick();
    d0.stop();
    const d = new SimulationRuntime({ ...config, ledgerSecret: 'a-completely-different-secret' });
    expect(d.persistenceStatus.status).toBe('signature-invalid');
    expect(d.sim.state.clock.tick).toBe(0);
    d.stop();

    // Corrupt or foreign-schema files are ignored, not crashed on.
    fs.writeFileSync(file, '{not json');
    const e = new SimulationRuntime(config);
    expect(e.sim.state.clock.tick).toBe(0);
    e.stop();
  });

  it('production refuses to start without secrets; dev generates and reuses a stored set', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' } as NodeJS.ProcessEnv, fs.mkdtempSync(path.join(os.tmpdir(), 'ap-x-')))).toThrow(/ARRAKIS_LEDGER_SECRET/);
    expect(() => cfg({ ARRAKIS_OPERATOR_TOKEN: ADMIN })).toThrow(/differ/);
    expect(() => cfg({ ARRAKIS_LEDGER_SECRET: 'short' })).toThrow(/16 characters/);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-dev-'));
    const env = { ARRAKIS_DATA_DIR: path.join(root, 'data') } as NodeJS.ProcessEnv;
    const one = loadConfig(env, root);
    const two = loadConfig(env, root);
    expect(one.ledgerSecret).toBe(two.ledgerSecret);
    expect(one.operatorToken).toBe(two.operatorToken);
    expect(one.devSecretsFile).toBeTruthy();
    expect((fs.statSync(one.devSecretsFile!).mode & 0o077) === 0).toBe(true);
  });
});


describe('.env loading and dev key provisioning', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ap-env-'));

  it('loadDotEnv fills only unset variables, strips quotes and comments, and never overrides the real environment', () => {
    const dir = tmp();
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, '# comment\nARRAKIS_OPERATOR_TOKEN="from-dotenv-operator-key"\nexport ARRAKIS_ADMIN_TOKEN=from-dotenv-admin-key # trailing\nPORT=9999\nEMPTY=\n');
    const env: NodeJS.ProcessEnv = { PORT: '4100' };
    const loaded = loadDotEnv(file, env);
    expect(env.ARRAKIS_OPERATOR_TOKEN).toBe('from-dotenv-operator-key');
    expect(env.ARRAKIS_ADMIN_TOKEN).toBe('from-dotenv-admin-key');
    expect(env.PORT).toBe('4100');
    expect(loaded.sort()).toEqual(['ARRAKIS_ADMIN_TOKEN', 'ARRAKIS_OPERATOR_TOKEN']);
    expect(loadDotEnv(path.join(dir, 'missing.env'), {})).toEqual([]);
  });

  it('keys configured via .env are the ones the server authenticates (not silently replaced by generated dev keys)', async () => {
    const dir = tmp();
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'ARRAKIS_OPERATOR_TOKEN=dotenv-operator-key-123\nARRAKIS_ADMIN_TOKEN=dotenv-admin-key-45678\n');
    const env: NodeJS.ProcessEnv = { ARRAKIS_DATA_DIR: dir, ARRAKIS_PERSIST: 'false' };
    loadDotEnv(file, env);
    const cfg = loadConfig(env, dir);
    expect(cfg.operatorToken).toBe('dotenv-operator-key-123');
    expect(cfg.adminToken).toBe('dotenv-admin-key-45678');
  });

  it('with nothing configured, development generates distinct keys that authenticate as operator/admin and are reused on restart', () => {
    const dir = tmp();
    const env = { ARRAKIS_DATA_DIR: dir } as NodeJS.ProcessEnv;
    const a = loadConfig(env, dir);
    expect(a.devSecretsFile).toBeTruthy();
    expect(a.operatorToken).not.toBe(a.adminToken);
    expect(a.operatorToken.length).toBeGreaterThanOrEqual(12);
    expect(loadConfig(env, dir).operatorToken).toBe(a.operatorToken);
    if (process.platform !== 'win32') expect(fs.statSync(a.devSecretsFile!).mode & 0o077).toBe(0);
  });
});
