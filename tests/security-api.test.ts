import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';
import { loadConfig, parseTrustProxy } from '../server/config';
import { SimulationRuntime } from '../server/runtime';
import { RING_SIZE, SecurityMonitor, SUSPICIOUS_AUTH_FAILURES } from '../server/securityMonitor';

const OP = 'operator-token-123456';
const ADMIN = 'admin-token-1234567';
const SECRET = 'sec-ledger-secret-0123456789';

let server: Server | null = null;
let runtime: SimulationRuntime | null = null;
let base = '';
let monitor: SecurityMonitor;

async function boot(env: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
  const config = loadConfig({
    ARRAKIS_LEDGER_SECRET: SECRET, ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: ADMIN, ARRAKIS_PERSIST: 'false',
    ARRAKIS_AUTOSTART: 'false', ARRAKIS_DATA_DIR: path.join(root, 'data'), ARRAKIS_RATE_LIMIT: '100000', ...env,
  } as NodeJS.ProcessEnv, root);
  runtime = new SimulationRuntime(config);
  monitor = new SecurityMonitor();
  const app = createApp(config, runtime, undefined, monitor);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  return { app, config };
}
afterEach(async () => {
  runtime?.stop(); runtime = null;
  if (server) await new Promise((r) => server!.close(r));
  server = null;
});

const call = async (method: string, url: string, body?: unknown, token?: string, headers: Record<string, string> = {}, raw?: string) => {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text };
};

// ---------------------------------------------------------------------------
// P1: rejection monitor
// ---------------------------------------------------------------------------
describe('rejection monitor', () => {
  it('records status and route of rejected requests and never a token or body', async () => {
    await boot();
    await call('POST', '/api/sim/pause', undefined, 'wrong-token-secret-value');
    await call('POST', '/api/sim/speed', { speedMultiplier: 'x', password: 'hunter2-body-secret' }, OP);
    await call('POST', '/api/sim/reset', undefined, OP);
    const r = await call('GET', '/api/security/rejections', undefined, OP);
    expect(r.status).toBe(200);
    expect(r.json.total).toBe(3);
    expect(r.json.byStatus).toMatchObject({ '401': 1, '400': 1, '403': 1 });
    expect(r.json.recent[0].route).toBe('/api/sim/reset'); // newest first
    expect(r.text).not.toContain('wrong-token-secret-value');
    expect(r.text).not.toContain('hunter2-body-secret');
    expect(r.text).not.toContain(OP);
    expect(r.text).not.toContain(ADMIN);
    expect(r.text).not.toContain('127.0.0.1'); // client is a salted hash, not the address
    expect(r.json.recent.some((x: any) => x.tokenPresented === true)).toBe(true);
  });

  it('is operator/admin only', async () => {
    await boot();
    expect((await call('GET', '/api/security/rejections')).status).toBe(401);
    expect((await call('GET', '/api/security/rejections', undefined, 'bad-token-xxxxxxxx')).status).toBe(401);
    expect((await call('GET', '/api/security/rejections', undefined, OP)).status).toBe(200);
    expect((await call('GET', '/api/security/rejections', undefined, ADMIN)).status).toBe(200);
    // a viewer (no token configured here means an anonymous read-only caller) is refused
    const v = await call('GET', '/api/security/rejections');
    expect([401, 403]).toContain(v.status);
  });

  it('keeps at most 50 recent entries and bounds the route table', () => {
    const m = new SecurityMonitor();
    for (let i = 0; i < 400; i++) m.record({ status: 400, code: 'VALIDATION', method: 'POST', route: `/api/fleet/unit-${i}/command`, role: 'operator', tokenPresented: true, client: 'c-10.0.0.1' });
    const s = m.snapshot();
    expect(RING_SIZE).toBe(50);
    expect(s.recent).toHaveLength(50);
    expect(s.total).toBe(400);
    expect(Object.keys(s.byRoute).length).toBeLessThanOrEqual(101);
  });

  it('warns CRITICAL on repeated auth failures from one client and WARNING on 429s', () => {
    let t = 1_000_000;
    const m = new SecurityMonitor(() => t);
    for (let i = 0; i < SUSPICIOUS_AUTH_FAILURES; i++) { m.record({ status: 401, code: 'UNAUTHENTICATED', method: 'POST', route: '/api/sim/pause', role: null, tokenPresented: true, client: 'c-9.9.9.9' }); t += 1000; }
    expect(m.snapshot().warnings.some((w) => w.level === 'CRITICAL' && w.kind === 'repeated-auth-failures')).toBe(true);
    const m2 = new SecurityMonitor(() => t);
    for (let i = 0; i < SUSPICIOUS_AUTH_FAILURES - 1; i++) m2.record({ status: 401, code: 'UNAUTHENTICATED', method: 'POST', route: '/x', role: null, tokenPresented: true, client: 'c-9.9.9.9' });
    expect(m2.snapshot().warnings.some((w) => w.kind === 'repeated-auth-failures')).toBe(false);
    m2.record({ status: 429, code: 'RATE_LIMITED', method: 'POST', route: '/x', role: null, tokenPresented: false, client: 'c-9.9.9.9' });
    expect(m2.snapshot().warnings.some((w) => w.level === 'WARNING' && w.kind === 'rate-limited')).toBe(true);
    // failures spread over more than the 5 minute window do not accumulate
    const m3 = new SecurityMonitor(() => t);
    for (let i = 0; i < SUSPICIOUS_AUTH_FAILURES; i++) { m3.record({ status: 401, code: 'U', method: 'POST', route: '/x', role: null, tokenPresented: true, client: 'c-8.8.8.8' }); t += 120_000; }
    expect(m3.snapshot().warnings.some((w) => w.kind === 'repeated-auth-failures')).toBe(false);
  });

  it('does not record successful requests and does not touch the ledger or the simulation state', async () => {
    await boot();
    const before = JSON.stringify(runtime!.sim.state.audit);
    await call('POST', '/api/sim/pause', undefined, OP);
    await call('POST', '/api/sim/pause', undefined, 'nope-nope-nope-nope');
    expect(monitor.snapshot().total).toBe(1);
    expect(JSON.stringify(runtime!.sim.state.audit)).toBe(before);
  });
});

describe('reset permission change', () => {
  it('operator is refused, admin is allowed, nothing changes on refusal', async () => {
    await boot();
    for (let i = 0; i < 3; i++) runtime!.sim.tick();
    const r = await call('POST', '/api/sim/reset', undefined, OP);
    expect(r.status).toBe(403);
    expect(runtime!.sim.state.clock.tick).toBe(3);
    expect((await call('POST', '/api/sim/reset', undefined, ADMIN)).status).toBe(200);
    expect(runtime!.sim.state.clock.tick).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// P3: invalid input on EVERY mutating route
// ---------------------------------------------------------------------------
type Row = { method: 'POST' | 'PATCH'; url: string; token: string; bad?: unknown; note?: string; /** read-only computation open to anonymous viewers by design (changes no state) */ viewer?: boolean };
const ROUTES: Row[] = [
  { method: 'POST', url: '/api/pathfinding/solve', token: OP, viewer: true, bad: { start: 'x', goal: 7 } },
  { method: 'POST', url: '/api/spice/optimize', token: OP, viewer: true, bad: { waterBudget: 'lots', fleet: -1 } },
  { method: 'POST', url: '/api/sim/start', token: OP, note: 'no body' },
  { method: 'POST', url: '/api/sim/resume', token: OP, note: 'no body' },
  { method: 'POST', url: '/api/sim/pause', token: OP, note: 'no body' },
  { method: 'POST', url: '/api/sim/step', token: OP, note: 'no body' },
  { method: 'POST', url: '/api/sim/speed', token: OP, bad: { speedMultiplier: 'fast' } },
  { method: 'POST', url: '/api/sim/reset', token: ADMIN, note: 'no body' },
  { method: 'POST', url: '/api/sim/scenario', token: OP, bad: { scenario: 'not-a-scenario' } },
  { method: 'PATCH', url: '/api/sim/scenario-config', token: OP, bad: { stormIntensity: 'x' } },
  { method: 'POST', url: '/api/live', token: OP, bad: { enabled: 'yes please' } },
  { method: 'POST', url: '/api/environment', token: OP, bad: { mode: 'TELEPORT' } },
  { method: 'POST', url: '/api/terrain-source', token: OP, bad: { mode: 'TELEPORT' } },
  { method: 'POST', url: '/api/spice/apply', token: OP, bad: { waterBudget: 'x' } },
  { method: 'POST', url: '/api/spice/autopilot', token: OP, bad: { enabled: 'maybe' } },
  { method: 'POST', url: '/api/sandworm/thumper', token: OP, bad: { location: 'here' } },
  { method: 'POST', url: '/api/sandworm/recall', token: OP, bad: { recall: 'now' } },
  { method: 'POST', url: '/api/zones/zone-1/lock', token: OP, bad: { locked: 'sure' } },
  { method: 'POST', url: '/api/water/policy', token: OP, bad: { reserveFloorPct: 'x' } },
  { method: 'POST', url: '/api/water/override', token: OP, bad: { mode: 'flood-everything' } },
  { method: 'POST', url: '/api/security/audit', token: OP, note: 'no body' },
  { method: 'POST', url: '/api/security/inject', token: ADMIN, bad: { kind: 'format-disk' } },
  { method: 'POST', url: '/api/fleet/recalculate', token: OP, note: 'no body' },
  { method: 'POST', url: '/api/fleet/prefs', token: OP, bad: { avoidStorms: 'x', riskTolerance: 99 } },
  { method: 'POST', url: '/api/fleet/unit-1/command', token: OP, bad: { command: 'self-destruct' } },
  { method: 'POST', url: '/api/fleet/unit-1/dispatch', token: OP, bad: { targetId: 12345 } },
  { method: 'POST', url: '/api/pathfinding/terrain', token: OP, bad: { cells: [{ x: 'a', y: 1, terrain: 'lava' }] } },
  { method: 'POST', url: '/api/pathfinding/terrain/reset', token: OP, note: 'no body' },
  { method: 'POST', url: '/api/alerts/ack', token: OP, bad: { ids: 'all' } },
  { method: 'POST', url: '/api/alerts/ack-all', token: OP, note: 'no body' },
];

/** Every mutating route actually registered on the app (read from the express router), so a new route cannot be forgotten. */
function registeredMutating(app: any): string[] {
  const out: string[] = [];
  for (const layer of app._router.stack) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) if (m !== 'get' && m !== 'head' && m !== 'options') out.push(`${m.toUpperCase()} ${layer.route.path}`);
  }
  return out.sort();
}
const norm = (u: string) => u.replace(/\/zones\/[^/]+\//, '/zones/:zoneId/').replace(/\/fleet\/unit-1\//, '/fleet/:unitId/');

describe('invalid input on every mutating route', () => {
  it('the table covers exactly the routes the app registers', async () => {
    const { app } = await boot();
    const reg = registeredMutating(app);
    const tbl = ROUTES.map((r) => `${r.method} ${norm(r.url)}`).sort();
    expect(tbl).toEqual(reg);
    expect(reg.length).toBeGreaterThanOrEqual(30);
  });

  for (const r of ROUTES) {
    it(`${r.method} ${r.url}: no token 401, malformed JSON 400, oversize 413${r.bad ? ', invalid body 400' : ''}`, async () => {
      await boot();
      if (!r.viewer) {
        expect((await call(r.method, r.url)).status).toBe(401);
        expect((await call(r.method, r.url, undefined, 'nope-nope-nope-nope')).status).toBe(401);
      } else {
        expect((await call(r.method, r.url, undefined, 'nope-nope-nope-nope')).status, 'a wrong token is never silently downgraded').toBe(401);
      }
      const before = JSON.stringify(runtime!.sim.state.clock) + runtime!.sim.state.ledgerTotal;
      const mal = await call(r.method, r.url, undefined, r.token, {}, '{"broken":');
      expect(mal.status, 'malformed json').toBe(400);
      expect(mal.json?.error?.code ?? mal.json?.code).toBeTruthy();
      const big = await call(r.method, r.url, undefined, r.token, {}, JSON.stringify({ pad: 'x'.repeat(70_000) }));
      expect(big.status, 'oversize').toBe(413);
      if (r.bad !== undefined) {
        const res = await call(r.method, r.url, r.bad, r.token);
        expect(res.status, `invalid body -> ${res.text.slice(0, 160)}`).toBe(400);
        expect(res.text).not.toMatch(/at .*\.ts:\d+/); // no stack traces
      }
      expect(JSON.stringify(runtime!.sim.state.clock) + runtime!.sim.state.ledgerTotal).toBe(before);
    });
  }

  it('an operator token cannot use admin routes, on every admin route', async () => {
    await boot();
    for (const r of ROUTES.filter((x) => x.token === ADMIN)) expect((await call(r.method, r.url, r.bad ?? {}, OP)).status, r.url).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// P3: replay of identical commands (what is and is not protected)
// ---------------------------------------------------------------------------
describe('replayed identical commands', () => {
  it('an identical captured request is accepted again: there is NO replay protection (documented)', async () => {
    await boot();
    const a = await call('POST', '/api/sim/speed', { speedMultiplier: 4 }, OP);
    const b = await call('POST', '/api/sim/speed', { speedMultiplier: 4 }, OP);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
  });

  it('replaying a state-dependent command is rejected by state, not by replay detection', async () => {
    await boot();
    runtime!.sim.setRunning(true, 'operator');
    const a = await call('POST', '/api/sim/step', undefined, OP);
    expect(a.status).toBe(409);
    const b = await call('POST', '/api/sim/step', undefined, OP);
    expect(b.status).toBe(409);
  });

  it('every accepted mutation is attributed to a role in the audit trail', async () => {
    await boot();
    await call('POST', '/api/sim/speed', { speedMultiplier: 2 }, OP);
    const ev = runtime!.sim.state.events.filter((e: any) => JSON.stringify(e).includes('operator'));
    expect(ev.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// P3: rate limit and trusted proxy
// ---------------------------------------------------------------------------
describe('rate limit and trust proxy', () => {
  it('429 after the per-minute limit, recorded as a WARNING', async () => {
    await boot({ ARRAKIS_RATE_LIMIT: '5' });
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await call('POST', '/api/sim/pause', undefined, OP)).status);
    expect(codes.filter((c) => c === 429).length).toBe(3);
    const r = await call('GET', '/api/security/rejections', undefined, OP);
    expect(r.json.byStatus['429']).toBe(3);
    expect(r.json.warnings.some((w: any) => w.kind === 'rate-limited')).toBe(true);
  });

  it('default (proxy trust OFF): a spoofed X-Forwarded-For cannot evade or shift the limit', async () => {
    await boot({ ARRAKIS_RATE_LIMIT: '4' });
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await call('POST', '/api/sim/pause', undefined, OP, { 'x-forwarded-for': `203.0.113.${i + 1}` })).status);
    expect(codes.filter((c) => c === 429).length).toBe(3);
  });

  it('with ARRAKIS_TRUST_PROXY=1, the forwarded client address is the bucket key', async () => {
    await boot({ ARRAKIS_RATE_LIMIT: '4', ARRAKIS_TRUST_PROXY: '1' });
    const a: number[] = [], b: number[] = [];
    for (let i = 0; i < 6; i++) a.push((await call('POST', '/api/sim/pause', undefined, OP, { 'x-forwarded-for': '198.51.100.1' })).status);
    for (let i = 0; i < 3; i++) b.push((await call('POST', '/api/sim/pause', undefined, OP, { 'x-forwarded-for': '198.51.100.2' })).status);
    expect(a.filter((c) => c === 429).length).toBe(2);
    expect(b.every((c) => c === 200)).toBe(true);
  });

  it('parseTrustProxy is strict', () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('')).toBe(false);
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('0')).toBe(false);
    expect(parseTrustProxy('1')).toBe(1);
    expect(parseTrustProxy('2')).toBe(2);
    expect(() => parseTrustProxy('true')).toThrow(/spoof/);
    expect(() => parseTrustProxy('99')).toThrow();
    expect(() => parseTrustProxy('-1')).toThrow();
    expect(parseTrustProxy('loopback')).toBe('loopback');
    expect(parseTrustProxy('10.0.0.0/8, 192.168.1.5')).toBe('10.0.0.0/8,192.168.1.5');
  });
});
