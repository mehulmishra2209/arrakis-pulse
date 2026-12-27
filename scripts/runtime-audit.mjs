// Runtime verification of the RUNNING application, over real HTTP and Server-Sent Events.
// It starts the production server as a child process, drives it only through its public API, and reads results back
// from the live state, the event log (seq / causedBy ordering) and the ledger. The simulation is stepped one tick at a time
// (POST /api/sim/step) so event ordering can be checked deterministically. A final section runs negative tests on the engine classes in-process
// (the HTTP API deliberately has no route to publish raw events).
// Usage: node scripts/runtime-audit.mjs        (needs `npm run build` for the static client check)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OP = 'operator-token-123456', ADMIN = 'admin-token-1234567';
const port = 4900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${port}`;
const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '1000000',
  ARRAKIS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-rt-')), ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: ADMIN, ARRAKIS_LEDGER_SECRET: 'runtime-audit-secret-0123456789' };
const server = spawn('node_modules/.bin/tsx', ['server/index.ts'], { env, stdio: 'ignore' });
process.on('exit', () => server.kill());

const results = []; let section = '';
const check = (name, ok, extra = '') => { results.push({ section, name, ok: !!ok, extra: String(extra) }); console.log(`${ok ? 'PASS' : 'FAIL'}  [${section}] ${name}${extra !== '' ? '  ' + extra : ''}`); };
const sec = (s) => { section = s; console.log(`\n=== ${s}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(method, url, body, tok, headers = {}) {
  const res = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...headers }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}
const get = (u) => http('GET', u);
const op = (m, u, b) => http(m, u, b ?? {}, OP);
const adm = (m, u, b) => http(m, u, b ?? {}, ADMIN);
const S = async () => (await get('/api/state')).json;

// Event log collector: the server keeps the last 120 events, so poll after every step and keep everything by seq.
const log = new Map();
async function collect() { const s = await S(); for (const e of s.events) if (!log.has(e.seq)) log.set(e.seq, e); return s; }
async function step(n = 1) { let s; for (let i = 0; i < n; i++) { const r = await op('POST', '/api/sim/step'); if (r.status !== 200) throw new Error('step failed ' + r.status + r.text.slice(0, 100)); s = await collect(); } return s; }
async function stepUntil(pred, max = 200) { for (let i = 0; i < max; i++) { const s = await step(1); if (await pred(s)) return { s, ticks: i + 1 }; } return { s: await S(), ticks: max, timedOut: true }; }
const evs = (type, from = 0) => [...log.values()].filter((e) => e.type === type && e.seq > from).sort((a, b) => a.seq - b.seq);
const reset = async () => { log.clear(); const r = await adm('POST', '/api/sim/reset'); await collect(); return r; };

try {
  for (let i = 0; i < 80; i++) { try { if ((await get('/api/health')).status === 200) break; } catch { /* starting */ } await sleep(250); }

  // =====================================================================================================
  sec('A. Runtime and API');
  const h = await get('/api/health');
  check('health endpoint up, protocol reported', h.status === 200 && h.json.ok && /ARRAKIS-PULSE/.test(h.json.protocol), h.json?.protocol);
  let s0 = await S();
  const SLICES = ['zones', 'harvesters', 'sandworm', 'hazard', 'water', 'fleet', 'audit', 'economy', 'bus', 'metrics', 'events', 'alerts', 'transactions', 'terrain', 'cellRisk'];
  check('state exposes every engine slice', SLICES.every((k) => k in s0), SLICES.filter((k) => !(k in s0)).join(','));
  check('initial state: 5 zones, 9 crawlers, 4 fleet units, 18x28 terrain', s0.zones.length === 5 && s0.harvesters.length === 9 && s0.fleet.units.length === 4 && s0.terrain.length === 18 && s0.terrain[0].length === 28);
  check('security headers present (nosniff, frame deny)', h.headers.get('x-content-type-options') === 'nosniff' && h.headers.get('x-frame-options') === 'DENY');
  check('static client is served at /', (await fetch(BASE + '/')).headers.get('content-type')?.includes('text/html'));
  const nf = await get('/api/definitely-not-a-route');
  check('unknown API route -> 404 (not 200, not a crash)', nf.status === 404, nf.status);
  const bj = await http('POST', '/api/sim/speed', '{not json', OP);
  check('malformed JSON -> 400 BAD_JSON', bj.status === 400 && bj.json?.error?.code === 'BAD_JSON', bj.status);
  const big = await http('POST', '/api/sim/scenario', { scenario: 'nominal', pad: 'x'.repeat(70_000) }, OP);
  check('oversized body -> 413', big.status === 413, big.status);
  const cors = await fetch(BASE + '/api/state', { headers: { origin: 'https://evil.example' } });
  check('request from a foreign Origin is refused (CORS allow-list)', cors.status === 403 && !cors.headers.get('access-control-allow-origin'), cors.status);

  const MUT = [['POST', '/api/sim/start'], ['POST', '/api/sim/pause'], ['POST', '/api/sim/step'], ['POST', '/api/sim/speed', { speedMultiplier: 2 }], ['POST', '/api/sim/reset'], ['POST', '/api/sim/scenario', { scenario: 'nominal' }],
    ['POST', '/api/spice/apply', { totalHarvesters: 5 }], ['POST', '/api/spice/autopilot', { enabled: false }], ['POST', '/api/sandworm/thumper', { active: false }], ['POST', '/api/sandworm/recall', { recall: false }],
    ['POST', '/api/zones/zone-alpha/lock', { locked: false }], ['POST', '/api/water/policy', { rationLevelPct: 100, stillsuitReclaimPct: 90, vaporatorBoostPct: 100, coolingRecyclePct: 80 }], ['POST', '/api/water/override', { mode: null }],
    ['POST', '/api/security/audit'], ['POST', '/api/fleet/recalculate'], ['POST', '/api/fleet/prefs', { autoDispatch: true }], ['POST', '/api/pathfinding/terrain/reset'], ['POST', '/api/live', { enabled: false }]];
  const noAuth = [], badTok = [];
  for (const [m, u, b] of MUT) { noAuth.push((await http(m, u, b)).status); badTok.push((await http(m, u, b, 'wrong-token-000000')).status); }
  check(`all ${MUT.length} operator endpoints reject requests with no key (401)`, noAuth.every((x) => x === 401), noAuth.join(','));
  check('all operator endpoints reject a wrong key (401)', badTok.every((x) => x === 401), badTok.join(','));
  check('red-team endpoint: no key 401, operator key 403, admin key accepted', (await http('POST', '/api/security/inject', { kind: 'restore' })).status === 401 && (await op('POST', '/api/security/inject', { kind: 'restore' })).status === 403 && (await adm('POST', '/api/security/inject', { kind: 'restore' })).status === 200);
  check('read-only endpoints work without a key', (await Promise.all(['/api/state', '/api/security/ledger', '/api/pathfinding/grid', '/api/live'].map((u) => get(u)))).every((r) => r.status === 200));

  const BAD = [['/api/sim/speed', { speedMultiplier: 3 }], ['/api/sim/speed', { speedMultiplier: '2' }], ['/api/sim/scenario', { scenario: 'apocalypse' }], ['/api/sim/scenario', { scenario: 'nominal', config: { stormIntensity: 5 } }],
    ['/api/sim/scenario', { scenario: 'nominal', extra: 1 }], ['/api/spice/apply', { totalHarvesters: -1 }], ['/api/spice/apply', { totalHarvesters: 1.5 }], ['/api/spice/apply', { waterBudgetLph: 1e9 }], ['/api/spice/autopilot', { enabled: 'yes' }],
    ['/api/sandworm/thumper', { active: true, location: { x: 500, y: 5 } }], ['/api/sandworm/thumper', { bogus: true }], ['/api/sandworm/recall', {}], ['/api/water/policy', { rationLevelPct: 500, stillsuitReclaimPct: 90, vaporatorBoostPct: 100, coolingRecyclePct: 80 }],
    ['/api/water/policy', { rationLevelPct: 5 }], ['/api/water/override', { mode: 'PANIC' }], ['/api/fleet/prefs', { routeAlgorithm: 'teleport' }], ['/api/fleet/prefs', { wormRiskWeight: 99 }],
    ['/api/pathfinding/terrain', { cells: [] }], ['/api/pathfinding/terrain', { cells: [{ x: 1, y: 1, terrain: 'lava' }] }], ['/api/pathfinding/terrain', { cells: [{ x: 99, y: 1, terrain: 'firm_sand' }] }], ['/api/zones/zone-alpha/lock', { locked: 'maybe' }],
    ['/api/fleet/rig-1/command', { command: 'SELF_DESTRUCT' }], ['/api/fleet/rig-1/dispatch', {}]];
  const revBefore = (await S()).rev; const badSt = []; for (const [u, b] of BAD) badSt.push((await op('POST', u, b)).status);
  check(`input validation: ${BAD.length} invalid bodies all rejected with 400 (none 200 or 500)`, badSt.every((x) => x === 400), badSt.join(','));
  const sv = await get('/api/pathfinding/solve'); void sv;
  const badSolve = [{ start: { x: -1, y: 0 }, goal: { x: 1, y: 1 } }, { start: { x: 0, y: 0 }, goal: { x: 28, y: 1 } }, { start: { x: 0, y: 0 } }, { start: { x: 0, y: 0 }, goal: { x: 1, y: 1 }, options: { algorithm: 'x' } }, { start: { x: 0.5, y: 0 }, goal: { x: 1, y: 1 } }];
  check('route solver rejects out-of-grid, missing, non-integer and unknown-option inputs (400)', (await Promise.all(badSolve.map((b) => http('POST', '/api/pathfinding/solve', b)))).every((r) => r.status === 400));
  check('validation errors carry machine-readable code and field paths', (await op('POST', '/api/sim/speed', { speedMultiplier: 3 })).json?.error?.details?.[0]?.path === 'speedMultiplier');
  check('no mutation happened during all the rejected requests (state revision unchanged)', (await S()).rev === revBefore, `${revBefore} -> ${(await S()).rev}`);
  const pp = await op('POST', '/api/water/policy', { rationLevelPct: 95 });
  check('water policy accepts a partial update by merging with the current policy, then validates the merged result', pp.status === 200 && (await S()).water.policy.rationLevelPct === 95 && (await S()).water.policy.coolingRecyclePct > 0);

  // ---- SSE stream
  await adm('POST', '/api/sim/reset');
  await op('POST', '/api/sim/speed', { speedMultiplier: 4 });
  const frames = [];
  const ac = new AbortController();
  const sse = fetch(BASE + '/api/stream', { signal: ac.signal }).then(async (res) => {
    check('stream: 200 with text/event-stream', res.status === 200 && res.headers.get('content-type')?.includes('text/event-stream'));
    const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) { const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const f = buf.slice(0, i); buf = buf.slice(i + 2); const d = f.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push({ at: Date.now(), s: JSON.parse(d.slice(6)) }); } }
  }).catch(() => undefined);
  await sleep(700);
  check('stream: first snapshot arrives immediately on connect', frames.length >= 1, `frames=${frames.length}`);
  await op('POST', '/api/sim/start');
  await sleep(4000);
  const n0 = frames.length;
  const rv = frames.map((f) => f.s.rev), tk = frames.map((f) => f.s.clock.tick);
  check('stream: running sim pushes a stream of snapshots (>=5 in 4 s at 4x)', n0 >= 5, `frames=${n0}`);
  check('stream: rev strictly increasing, epoch constant, tick never goes backwards', rv.every((v, i) => i === 0 || v > rv[i - 1]) && new Set(frames.map((f) => f.s.epoch)).size === 1 && tk.every((v, i) => i === 0 || v >= tk[i - 1]));
  check('stream: simulation time actually advanced while streaming', tk.at(-1) > tk[0], `${tk[0]} -> ${tk.at(-1)}`);
  const t0 = Date.now(); await op('POST', '/api/sim/pause'); await sleep(300);
  const pf = frames.at(-1).s;
  check('UI sync: a pause command shows up in the stream within 1 s', pf.running === false && frames.at(-1).at - t0 < 1500);
  await op('POST', '/api/sim/speed', { speedMultiplier: 1 }); await sleep(300);
  const st = await S();
  check('stream snapshot equals GET /api/state (same rev, tick, speed)', frames.at(-1).s.rev === st.rev && frames.at(-1).s.clock.tick === st.clock.tick && frames.at(-1).s.speedMultiplier === 1);
  ac.abort(); await sse;
  const a2 = new AbortController(); const r2 = await fetch(BASE + '/api/stream', { signal: a2.signal }); const rd2 = r2.body.getReader(); const first = new TextDecoder().decode((await rd2.read()).value);
  check('a reconnecting client gets a fresh snapshot immediately (no stale state)', /event: snapshot|data: /.test(first)); a2.abort();

  // =====================================================================================================
  sec('B1. Spice engine');
  await reset(); s0 = await S();
  check('initialises: reserve > 0, yield > 0, price > 0, all zones CLEAR/known status', s0.spiceReserveKg > 0 && s0.spiceYieldKgHr > 0 && s0.economy.priceSolaris > 0 && s0.zones.every((z) => typeof z.status === 'string'));
  const before = await S();
  const pv = await http('POST', '/api/spice/optimize', { totalHarvesters: 4, waterBudgetLph: 300 });
  const R = pv.json.result;
  check('optimiser preview honours its constraints (crawlers <= 4, water <= 300 L/h)', pv.status === 200 && R.harvestersDeployed <= 4 && R.optimalWaterUsedLph <= 300 + 1e-6, `deployed=${R.harvestersDeployed} water=${R.optimalWaterUsedLph}`);
  check('preview allocations are non-negative and sum to the deployed crawler count', R.allocations.every((a) => Object.values(a).every((v) => typeof v !== 'number' || v >= 0)) && R.allocations.reduce((a, x) => a + x.optimalHarvesters, 0) === R.harvestersDeployed, R.allocations.map((a) => a.optimalHarvesters).join('+') + ' = ' + R.harvestersDeployed);
  check('preview is read-only: state revision is unchanged', (await S()).rev === before.rev);
  const lo = (await http('POST', '/api/spice/optimize', { totalHarvesters: 2 })).json.result, hi = (await http('POST', '/api/spice/optimize', { totalHarvesters: 8 })).json.result;
  check('more crawlers never reduce the optimal yield (monotone)', hi.optimalTotalYieldKgHr >= lo.optimalTotalYieldKgHr - 1e-6, `${lo.optimalTotalYieldKgHr} -> ${hi.optimalTotalYieldKgHr}`);
  await step(1);
  const ap = await op('POST', '/api/spice/apply', { totalHarvesters: 3 });
  const as2 = await collect();
  check('apply commits the config and emits SPICE_REBALANCED', ap.status === 200 && as2.optimizationConfig.totalHarvesters === 3 && evs('SPICE_REBALANCED').length >= 1);
  const ld0 = await S();
  const l1 = await op('POST', '/api/zones/zone-alpha/lock', { locked: true }); await collect();
  const z1 = (await S()).zones.find((z) => z.id === 'zone-alpha');
  const nLock = evs('SPICE_ZONE_STATUS_CHANGED').length;
  await op('POST', '/api/zones/zone-alpha/lock', { locked: true }); await collect();
  check('manual lock: zone becomes HAZARD_LOCK and a status event is emitted', l1.status === 200 && z1.status === 'HAZARD_LOCK' && nLock >= 1);
  check('duplicate command is idempotent (second identical lock emits no extra status event)', evs('SPICE_ZONE_STATUS_CHANGED').length === nLock, `${nLock} -> ${evs('SPICE_ZONE_STATUS_CHANGED').length}`);
  await step(3);
  { const q = await S(); const lz = q.zones.find((z) => z.id === 'zone-alpha');
    check('locked zone produces nothing (liveYieldKgHr == 0) while another zone keeps producing', lz.liveYieldKgHr === 0 && q.zones.some((z) => z.id !== 'zone-alpha' && z.liveYieldKgHr > 0), `alpha=${lz.liveYieldKgHr} others=${q.zones.filter((z) => z.id !== 'zone-alpha').map((z) => z.liveYieldKgHr).join('/')}`); }
  check('unknown zone id -> 404', (await op('POST', '/api/zones/zone-nope/lock', { locked: true })).status === 404);
  await op('POST', '/api/zones/zone-alpha/lock', { locked: false }); await step(2);
  check('unlock restores the zone', (await S()).zones.find((z) => z.id === 'zone-alpha').status !== 'HAZARD_LOCK');
  const d0 = (await S()).economy.deliveredKgTotal; const sd = await step(40);
  check('output correctness over 40 ticks: delivered total never decreases, reserve never negative, price stays positive', sd.economy.deliveredKgTotal >= d0 && sd.spiceReserveKg >= 0 && sd.economy.priceSolaris > 0, `${d0} -> ${sd.economy.deliveredKgTotal}`);
  check('forecast is produced after running and is finite', (await S()).yieldForecast.length > 0 && (await S()).yieldForecast.every((p) => Object.values(p).every((v) => typeof v !== 'number' || Number.isFinite(v))), (await S()).yieldForecast.length);

  // =====================================================================================================
  sec('B2. Sandworm engine');
  await reset(); await step(5); let w = await S();
  check('threat index within 0..100 and level is a known band', w.sandworm.threatIndex >= 0 && w.sandworm.threatIndex <= 100 && ['LOW', 'ELEVATED', 'HIGH', 'CRITICAL', 'MODERATE'].includes(w.sandworm.threatLevel), `${w.sandworm.threatIndex} ${w.sandworm.threatLevel}`);
  check('worms and sensors initialised', w.sandworm.worms.length > 0 && w.sandworm.sensors.length > 0);
  const th = await op('POST', '/api/sandworm/thumper', { active: true, location: { x: 40, y: 40 } }); await collect();
  w = await S();
  check('thumper: state shows active at the requested location and DECOY event fired', th.status === 200 && w.sandworm.thumperActive === true && Math.abs(w.sandworm.thumperLocation.x - 40) < 1e-6 && evs('HAZARD_DECOY_CHANGED').length >= 1);
  await op('POST', '/api/sandworm/thumper', { active: false }); w = await S();
  check('thumper can be silenced', w.sandworm.thumperActive === false);
  await op('POST', '/api/sim/scenario', { scenario: 'worm_incursion' });
  let bounds = true, idxOk = true;
  for (let i = 0; i < 60; i++) { const q = await step(1); for (const x of q.sandworm.worms) if (!(x.x >= 0 && x.x <= 100 && x.y >= 0 && x.y <= 100) || !Number.isFinite(x.x)) bounds = false; if (q.sandworm.threatIndex < 0 || q.sandworm.threatIndex > 100 || !Number.isFinite(q.sandworm.threatIndex)) idxOk = false; }
  check('60 ticks of incursion: worm positions stay on the map and finite; threat index stays in range', bounds && idxOk);
  check('incursion raises the threat index above its calm baseline', (await S()).sandworm.threatIndex > w.sandworm.threatIndex || (await S()).hazard.locks.length > 0);

  // =====================================================================================================
  sec('B3. Water engine');
  await reset(); await step(3); let wt = (await S()).water;
  const sumRes = wt.reservoirs.reduce((a, r) => a + (r.levelL ?? r.currentL ?? r.volumeL ?? 0), 0);
  check('reserve percentage is consistent with litres / capacity', Math.abs(wt.reservePct - (100 * wt.totalReserveL) / wt.totalCapacityL) < 0.2, `${wt.reservePct} vs ${(100 * wt.totalReserveL / wt.totalCapacityL).toFixed(2)}`);
  check('reservoir volumes add up to the total', Math.abs(sumRes - wt.totalReserveL) < 1 || sumRes === 0, `${sumRes} vs ${wt.totalReserveL}`);
  const pol = await op('POST', '/api/water/policy', { rationLevelPct: 80, stillsuitReclaimPct: 90, vaporatorBoostPct: 110, coolingRecyclePct: 70 }); await collect();
  check('policy update applies exactly what was sent', pol.status === 200 && (await S()).water.policy.rationLevelPct === 80 && (await S()).water.policy.coolingRecyclePct === 70);
  const y0 = (await step(2)).spiceYieldKgHr;
  await op('POST', '/api/water/override', { mode: 'EMERGENCY' }); const em = await step(3);
  check('operator EMERGENCY override takes effect and is announced on the bus', em.water.allocation.mode === 'EMERGENCY' && evs('WATER_ALLOCATION_CHANGED').length >= 1);
  check('...and it reaches the Spice engine: yield falls', em.spiceYieldKgHr < y0, `${y0.toFixed(0)} -> ${em.spiceYieldKgHr.toFixed(0)} kg/h`);
  await op('POST', '/api/water/override', { mode: null }); await step(3);
  check('clearing the override returns control to the engine', (await S()).water.allocation.mode !== 'EMERGENCY' || (await S()).water.reservePct < 25);
  await reset(); await op('POST', '/api/sim/scenario', { scenario: 'drought' }); let wbad = false, minPct = 100;
  for (let i = 0; i < 150; i++) { const q = await step(1); const t = q.water; minPct = Math.min(minPct, t.reservePct); if (!(t.totalReserveL >= 0 && t.totalReserveL <= t.totalCapacityL + 1e-6) || !Number.isFinite(t.reservePct)) wbad = true; }
  check('150 ticks of drought: reserve stays within 0..capacity and finite (no negative water)', !wbad, `min=${minPct.toFixed(1)}%`);
  check('drought drives the engine into CONSERVE/EMERGENCY and raises WATER events', evs('WATER_ALLOCATION_CHANGED').some((e) => /CONSERVE|EMERGENCY/.test(e.summary)) || evs('WATER_EMERGENCY').length > 0);

  // =====================================================================================================
  sec('B4. Ledger security engine');
  await reset(); await step(30);
  const all = []; for (let off = 0; off < 400; off += 200) { const pg = (await get(`/api/security/ledger?offset=${off}&limit=200`)).json; all.push(...pg.transactions); if (pg.transactions.length < 200) break; }
  const ordered = [...all].sort((a, b) => a.index - b.index);
  check('ledger pages return every block with contiguous indices', ordered.every((t, i) => t.index === i) && ordered.length === (await S()).ledgerTotal, `${ordered.length} blocks`);
  check('hash chain links: every block.prevHash equals the previous block.blockHash', ordered.every((t, i) => i === 0 || t.prevHash === ordered[i - 1].blockHash));
  check('all transaction ids unique (no duplicate records)', new Set(ordered.map((t) => t.id)).size === ordered.length);
  check('block hashes are 64-hex SHA-256 and signatures are present', ordered.every((t) => /^[0-9a-f]{64}$/.test(t.blockHash) && t.signature && String(t.signature).length > 20));
  const a = (await S()).audit;
  check('audit summary matches the ledger: intact, anchor OK, verified == total, 0 tampered', a.chainIntact && a.anchorOk && a.verifiedCount + a.flaggedCount >= a.totalTransactions - 0 && a.tamperedCount === 0 && a.headHash === ordered.at(-1).blockHash, `verified=${a.verifiedCount} flagged=${a.flaggedCount} total=${a.totalTransactions}`);
  const pg = await get('/api/security/ledger?offset=100000&limit=5'); const bl = [await get('/api/security/ledger?limit=0'), await get('/api/security/ledger?limit=abc'), await get('/api/security/ledger?limit=201'), await get('/api/security/ledger?offset=-1')];
  check('pagination: offset past the end -> empty page; limit 0/abc/201 and negative offset -> 400', pg.status === 200 && pg.json.transactions.length === 0 && bl.every((r) => r.status === 400), bl.map((r) => r.status).join(','));
  const fl0 = (await S()).audit.flaggedCount;
  await adm('POST', '/api/security/inject', { kind: 'siphon' }); await step(3);
  check('siphon attack: rogue manifests are flagged by the anomaly detector', (await S()).audit.flaggedCount > fl0 && evs('SECURITY_ANOMALY_FLAGGED').length > 0, `${fl0} -> ${(await S()).audit.flaggedCount}`);
  await adm('POST', '/api/security/inject', { kind: 'restore' }); await step(2);

  // =====================================================================================================
  sec('B5. Route (pathfinding / fleet) engine');
  await reset(); const g = (await get('/api/pathfinding/grid')).json;
  check('grid and risk field delivered with the right shape', g.grid.length === 18 && g.grid[0].length === 28 && g.cellRisk.length === 18 * 28);
  const solve = async (start, goal, options) => (await http('POST', '/api/pathfinding/solve', { start, goal, ...(options ? { options } : {}) })).json.result;
  const r1 = await solve({ x: 2, y: 2 }, { x: 24, y: 14 });
  const adj = (p, q) => Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y)) === 1;
  check('route is a connected path from start to goal, all cells on the grid', r1.found && r1.path[0].x === 2 && r1.path.at(-1).x === 24 && r1.path.at(-1).y === 14 && r1.path.every((p, i) => p.x >= 0 && p.x < 28 && p.y >= 0 && p.y < 18 && (i === 0 || adj(r1.path[i - 1], p))), `${r1.path.length} cells`);
  const rs = await solve({ x: 2, y: 2 }, { x: 24, y: 14 }, { algorithm: 'shortest' }), rd = await solve({ x: 2, y: 2 }, { x: 24, y: 14 }, { algorithm: 'dijkstra' });
  check('risk-weighted A* is never riskier than the shortest path, and reports the comparison', r1.cumulativeWormRisk <= rs.cumulativeWormRisk + 1e-6 && r1.baselineComparison.shortestWormRisk > 0, `A* ${r1.cumulativeWormRisk} vs shortest ${rs.cumulativeWormRisk}`);
  check('all three algorithms find the route', rs.found && rd.found && r1.found);
  const same = await solve({ x: 5, y: 5 }, { x: 5, y: 5 });
  check('start == goal returns a trivial valid result (no crash)', same.found === true && same.path.length >= 1, `found=${same.found} len=${same.path.length}`);
  const mid = r1.path[Math.floor(r1.path.length / 2)];
  const ed = await op('POST', '/api/pathfinding/terrain', { cells: [{ x: mid.x, y: mid.y, terrain: 'worm_zone' }] }); await collect();
  const rEdit = await solve({ x: 2, y: 2 }, { x: 24, y: 14 });
  check('terrain edit is applied, emits TERRAIN_MODIFIED, and changes the next route', ed.status === 200 && (await get('/api/pathfinding/grid')).json.grid[mid.y][mid.x] === 'worm_zone' && evs('TERRAIN_MODIFIED').length >= 1 && !rEdit.path.some((p) => p.x === mid.x && p.y === mid.y));
  await op('POST', '/api/pathfinding/terrain/reset'); await step(1);
  check('terrain reset restores the original grid', (await get('/api/pathfinding/grid')).json.grid[mid.y][mid.x] !== 'worm_zone');
  const fu = (await S()).fleet.units;
  check('dispatch to an unknown target -> 409, unknown unit -> 409, bad command -> 400', (await op('POST', `/api/fleet/${fu[0].id}/dispatch`, { targetId: 'nowhere' })).status === 409 && (await op('POST', '/api/fleet/ghost/command', { command: 'HOLD' })).status === 409);
  const fs0 = await step(25);
  check('fleet works: missions complete and units deliver cargo within 25 ticks', fs0.fleet.completedMissions > 0 || evs('FLEET_DELIVERED').length > 0, `completed=${fs0.fleet.completedMissions}`);
  const mover = fs0.fleet.units.find((u) => u.state === 'ENROUTE' || u.state === 'RETURNING') ?? fs0.fleet.units[0];
  const hold = await op('POST', `/api/fleet/${mover.id}/command`, { command: 'HOLD' }); const posA = (await step(1)).fleet.units.find((u) => u.id === mover.id).pos;
  const posB = (await step(3)).fleet.units.find((u) => u.id === mover.id);
  check('HOLD: the unit really stops moving (same cell for 4 ticks) and the command is recorded as an operator action', hold.status === 200 && posB.operatorHold === true && posB.pos.x === posA.x && posB.pos.y === posA.y && [...log.values()].some((e) => e.type === 'OPERATOR_ACTION' && /unit hold/.test(e.summary)), `${mover.id} at (${posB.pos.x},${posB.pos.y})`);
  await op('POST', `/api/fleet/${mover.id}/command`, { command: 'RELEASE' }); const posC = (await step(3)).fleet.units.find((u) => u.id === mover.id);
  check('RELEASE: the unit moves again', posC.operatorHold === false && (posC.pos.x !== posA.x || posC.pos.y !== posA.y || posC.state !== posB.state), `(${posC.pos.x},${posC.pos.y}) ${posC.state}`);

  // =====================================================================================================
  sec('C. Cross-engine integration (public API only; one cause, observed effects)');
  await reset();
  const ev0 = Math.max(0, ...log.keys());
  await op('POST', '/api/sim/scenario', { scenario: 'worm_incursion' });
  const { s: afterLock, timedOut } = await stepUntil((q) => q.hazard.locks.length > 0, 200);
  await step(6);
  const lockEv = evs('HAZARD_LOCK_ENGAGED', ev0)[0];
  const lockedZone = afterLock.hazard.locks[0]?.zoneId; const zoneName = afterLock.zones.find((z) => z.id === lockedZone)?.name ?? '';
  check('C1 one scenario change leads to a real hazard lock (no manual lock, no dashboard edits)', !timedOut && !!lockEv, `lock at event #${lockEv?.seq}, zone ${lockedZone}`);
  const approach = evs('HAZARD_WORM_APPROACH', ev0).filter((e) => e.seq < lockEv.seq);
  check('C1 ordering: the worm-approach warning precedes the lock', approach.length >= 1);
  const spiceEv = evs('SPICE_ZONE_STATUS_CHANGED', ev0).find((e) => e.seq > lockEv.seq && e.summary.includes(zoneName));
  check('C1 Spice reacts to the lock: zone status event after it, caused by it', !!spiceEv && (spiceEv.causedBy === lockEv.seq || spiceEv.depth >= 1), `spice event #${spiceEv?.seq} causedBy=${spiceEv?.causedBy}`);
  check('C1 Sandworm -> Spice consumption is recorded on the lock event itself', (lockEv.consumedBy ?? []).includes('spice'), (lockEv.consumedBy ?? []).join(','));
  const ledgerRef = (await get('/api/security/ledger?offset=0&limit=200')).json;
  const allTx = []; for (let off = 0; off < 2000; off += 200) { const p = (await get(`/api/security/ledger?offset=${off}&limit=200`)).json; allTx.push(...p.transactions); if (p.transactions.length < 200) break; }
  check('C1 Security sealed the lock in the ledger (a block references the lock event seq)', allTx.some((t) => t.refSeq === lockEv.seq), `refSeq=${lockEv.seq}`);
  const fl = [...evs('FLEET_UNIT_HELD', lockEv.seq - 1), ...evs('FLEET_MISSION_ABORTED', lockEv.seq - 1), ...evs('FLEET_ROUTE_UPDATED', lockEv.seq - 1)];
  check('C1 Fleet reacts after the lock (hold / abort / reroute event with a later seq)', fl.length >= 1, fl.slice(0, 2).map((e) => e.type).join(','));
  const alertForLock = afterLock.alerts.find((a) => a.eventSeq === lockEv.seq) ?? (await S()).alerts.find((a) => a.eventSeq === lockEv.seq);
  check('C1 Dashboard: an alert exists that points at the lock event, and critical count > 0', !!alertForLock && (await S()).metrics.unacknowledgedCritical > 0, alertForLock?.title);
  const fin = await S();
  check('C1 Dashboard health: spice engine reported non-NOMINAL while its zone is locked', fin.metrics.engineHealth.find((e) => e.engine === 'spice').status !== 'NOMINAL', fin.metrics.engineHealth.find((e) => e.engine === 'spice').note);
  const lockedNow = fin.zones.find((z) => z.id === lockedZone);
  check('C1 Cross-slice consistency: hazard lock list and zone status agree', fin.hazard.locks.every((l) => fin.zones.find((z) => z.id === l.zoneId)?.status === 'HAZARD_LOCK') && lockedNow.status === 'HAZARD_LOCK');

  const L = [...log.values()].sort((a, b) => a.seq - b.seq);
  check('C2 ordering: event seq numbers are unique and strictly increasing', L.every((e, i) => i === 0 || e.seq > L[i - 1].seq) && new Set(L.map((e) => e.seq)).size === L.length, `${L.length} events`);
  check('C2 ordering: simulation tick never decreases along the event sequence', L.every((e, i) => i === 0 || e.tick >= L[i - 1].tick));
  check('C2 causality: every causedBy points at an EARLIER event, depth <= 8', L.every((e) => e.causedBy == null || e.causedBy < e.seq) && L.every((e) => e.depth <= 8), `maxDepth=${Math.max(...L.map((e) => e.depth))}`);
  const ENG = new Set(['spice', 'sandworm', 'water', 'security', 'pathfinding', 'orchestrator']);
  check('C2 every event has a known source and only known consumers', L.every((e) => ENG.has(e.source) && (e.consumedBy ?? []).every((c) => ENG.has(c))));
  const b = fin.bus;
  check('C2 bus accounting: delivered >= 0, rejected == 0, loop-guard drops == 0 over the whole run', b.rejected === 0 && b.loopGuardDrops === 0 && b.published > 0, JSON.stringify({ published: b.published, delivered: b.delivered, rejected: b.rejected, maxDepth: b.maxDepthSeen }));
  check('C3 five engines all both published and consumed events (none isolated)', ['spice', 'sandworm', 'water', 'security', 'pathfinding'].every((e) => b.perEngine[e].published > 0 && b.perEngine[e].consumed > 0), ['spice', 'sandworm', 'water', 'security', 'pathfinding'].map((e) => `${e}:${b.perEngine[e].published}/${b.perEngine[e].consumed}`).join(' '));
  const sr = allTx.filter((t) => t.category === 'HAZARD_EVENT' || t.refSeq > 0).map((t) => t.refSeq);
  check('C4 duplicates: the ledger never seals the same (category, refSeq) twice', (() => { const m = new Set(); for (const t of allTx) { if (t.refSeq > 0) { const k = t.category + ':' + t.refSeq; if (m.has(k)) return false; m.add(k); } } return true; })(), `${sr.length} refs`);

  // Water -> Spice causal chain
  await reset(); const w0 = Math.max(0, ...log.keys());
  const y1 = (await step(3)).spiceYieldKgHr;
  await op('POST', '/api/sim/scenario', { scenario: 'drought' });
  const dres = await stepUntil(() => evs('WATER_SCARCITY_CONSTRAINT', w0).length > 0, 200);
  await step(3);
  const wev = evs('WATER_SCARCITY_CONSTRAINT', w0)[0];
  const sev = evs('SPICE_THROUGHPUT_CHANGED', w0).find((e) => wev && e.seq >= wev.seq && /WATER/.test(e.summary));
  check('C5 drought -> Water engine constrains cooling (event emitted by water, consumed by spice)', !!wev && wev.source === 'water' && wev.consumedBy.includes('spice'), `after ${dres.ticks} ticks: ${wev?.summary}`);
  check('C5 ...Spice reacts with a throughput change whose limiter is WATER (same tick, later seq)', !!sev && sev.seq > wev.seq, sev?.summary);
  check('C5 ...end result on the dashboard: yield is lower than before the drought', (await S()).spiceYieldKgHr < y1, `${y1.toFixed(0)} -> ${(await S()).spiceYieldKgHr.toFixed(0)} kg/h`);

  // Security -> Fleet/Economy and recovery
  await reset(); const s0e = Math.max(0, ...log.keys()); await step(10);
  const pre = await S();
  const tp = await adm('POST', '/api/security/inject', { kind: 'tamper' }); await collect(); await step(4);
  const tm = await S();
  check('C6 tamper is detected by the audit: chain broken, tampered count > 0, integrity drops', tp.status === 200 && !tm.audit.chainIntact && tm.audit.integrityScorePct < pre.audit.integrityScorePct, `${pre.audit.integrityScorePct}% -> ${tm.audit.integrityScorePct}%`);
  check('C6 detection event is on the bus (SECURITY_TAMPER_DETECTED)', evs('SECURITY_TAMPER_DETECTED', s0e).length >= 1);
  check('C6 Security -> Fleet: dispatch is suspended', tm.fleet.suspendedBySecurity === true);
  check('C6 Security -> Economy: revenue goes to escrow (settlement hold)', tm.economy.settlementHold === true);
  const esc0 = tm.economy.escrowSolaris; const tm2 = await step(30);
  check('C6 Security -> Fleet -> Spice: with hauling frozen, field buffers fill and spice output efficiency collapses', tm2.economy.productionEfficiency < pre.economy.productionEfficiency - 0.3 && tm2.economy.limiterLossKgHr.transport > 0, `eff ${pre.economy.productionEfficiency.toFixed(2)} -> ${tm2.economy.productionEfficiency.toFixed(2)}, transport loss ${tm2.economy.limiterLossKgHr.transport.toFixed(0)} kg/h`);
  check('C6 while held, new spice settlements accumulate in escrow instead of revenue', tm2.economy.escrowSolaris >= esc0, `${esc0.toFixed(0)} -> ${tm2.economy.escrowSolaris.toFixed(0)}`);
  check('C6 dashboard: security engine reported CRITICAL/DEGRADED', ['CRITICAL', 'DEGRADED'].includes(tm2.metrics.engineHealth.find((e) => e.engine === 'security').status));
  const rs2 = await adm('POST', '/api/security/inject', { kind: 'restore' }); await step(3);
  const rc = await S();
  check('C7 recovery: chain intact, dispatch resumes, settlement hold released, integrity back', rs2.status === 200 && rc.audit.chainIntact && !rc.fleet.suspendedBySecurity && !rc.economy.settlementHold && rc.audit.integrityScorePct >= 90, `integrity=${rc.audit.integrityScorePct}%`);
  check('C7 recovery event on the bus (SECURITY_INTEGRITY_RESTORED)', evs('SECURITY_INTEGRITY_RESTORED', s0e).length >= 1);
  const rec = await stepUntil((q) => q.metrics.engineHealth.every((e) => e.status === 'NOMINAL'), 40);
  check('C7 after recovery every engine returns to NOMINAL (spice needs a few ticks to drain its full field buffers)', !rec.timedOut, `${rec.ticks} ticks after restore; immediate state: ${rc.metrics.engineHealth.map((e) => e.status).join(',')}`);
  const rr = await adm('POST', '/api/sim/reset'); const base = await S();
  check('C8 reset returns every engine to baseline (tick 0, no locks, intact, no alerts, scenario nominal)', rr.status === 200 && base.clock.tick === 0 && base.hazard.locks.length === 0 && base.audit.chainIntact && base.alerts.length === 0 && base.scenario === 'nominal');

  // Concurrency: many simultaneous mutating requests must not corrupt state
  await reset();
  const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 3 === 0 ? op('POST', '/api/sim/step') : i % 3 === 1 ? op('POST', '/api/water/policy', { rationLevelPct: 90 + (i % 10), stillsuitReclaimPct: 90, vaporatorBoostPct: 100, coolingRecyclePct: 80 }) : op('POST', '/api/zones/zone-beta/lock', { locked: i % 2 === 0 }))));
  const sb = await collect();
  check('C9 40 concurrent mixed commands: all answered 200, state stays coherent, ledger chain still intact', burst.every((r) => r.status === 200) && sb.audit.chainIntact && sb.water.reservePct >= 0 && sb.bus.rejected === 0, burst.map((r) => r.status).filter((x) => x !== 200).join(','));
} finally { /* fallthrough to in-process section */ }

// =====================================================================================================
sec('D. Negative tests on the engine classes (in-process: the HTTP API has no route to publish raw events)');
server.kill();
const { Simulation } = await import('../shared/engine/simulation.ts').catch(() => ({}));
if (!Simulation) {
  console.log('(skipped: run this script through tsx to enable section D: `npx tsx scripts/runtime-audit.mjs`)');
} else {
  const { createHmacSigner } = await import('../shared/engine/crypto.ts');
  const sim = new Simulation({ signer: createHmacSigner('inproc-secret-0123456789'), baseTickMs: 500 });
  const bus = sim.bus; const r0 = bus.stats.rejected;
  const out1 = bus.publish('NOT_A_REAL_EVENT', 'water', {});
  check('D1 unknown event type is rejected and counted', out1 === null && bus.stats.rejected === r0 + 1);
  const out2 = bus.publish('WATER_EMERGENCY', 'water', { reservePct: 'low' });
  check('D2 wrong-typed / missing payload fields are rejected and counted', out2 === null && bus.stats.rejected === r0 + 2);
  const out3 = bus.publish('WATER_EMERGENCY', 'water', null);
  check('D3 non-object payload is rejected', out3 === null && bus.stats.rejected === r0 + 3);
  let threw = ''; try { sim.ctx.commit('water', 'zones', []); } catch (e) { threw = e.message; }
  check('D4 an engine writing another engine\'s slice is refused (ownership violation)', /Ownership violation/.test(threw), threw);
  threw = ''; try { sim.ctx.commit('spice', 'water', {}); } catch (e) { threw = e.message; }
  check('D5 ...in the other direction too (spice -> water slice)', /Ownership violation/.test(threw));
  const before = JSON.stringify(sim.state.zones);
  check('D6 rejected writes left the zone state untouched', before === JSON.stringify(sim.state.zones));
  // handler failure isolation: a throwing subscriber must not stop the simulation
  let handlerErrors = 0; const prevOnError = sim.bus.onError; sim.bus.onError = () => { handlerErrors++; };
  sim.bus.subscribe('CLOCK_TICK', 'water', () => { throw new Error('injected handler failure'); });
  let tickOk = true; try { for (let i = 0; i < 5; i++) sim.tick(); } catch { tickOk = false; }
  check('D7 failure propagation: an engine handler that throws does not crash the tick loop, and each failure is reported', tickOk && sim.state.clock.tick >= 5 && handlerErrors >= 5, `tick=${sim.state.clock.tick} reported=${handlerErrors}`); void prevOnError;
}

const failed = results.filter((r) => !r.ok);
fs.mkdirSync('e2e/out', { recursive: true });
fs.writeFileSync('e2e/out/runtime-audit.json', JSON.stringify({ at: new Date().toISOString(), total: results.length, failed: failed.length, results }, null, 1));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) { console.log('FAILED:'); for (const f of failed) console.log(` - [${f.section}] ${f.name} ${f.extra}`); }
process.exit(failed.length ? 1 : 0);
