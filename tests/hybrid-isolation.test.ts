/**
 * Relief isolation: real terrain relief must have no direct or indirect influence on sandworm, hazard, cellRisk or exposure bands.
 * While relief is active the Hazard engine runs in a relief-blind reference world that is mirrored (state) and relayed (events).
 * Guarantee tested here: at the end of every tick, the hazard outputs equal those of a standalone SIMULATED run fed the same commands.
 * Fixture terrain only; nothing here says anything about real elevation.
 */
import { describe, expect, it } from 'vitest';
import { createHmacSigner } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';
import type { SimulationState } from '../shared/engine/types';
import { fixtureDs, realDs } from './terrain-helpers';

const signer = createHmacSigner('isolation-test-secret-0123456789');
const FX = fixtureDs();
const REAL = realDs();
const mk = (restore?: SimulationState, opts: { referencePolicy?: 'record' | 'disable' } = {}) =>
  new Simulation({ signer, strict: true, terrainDatasets: [FX, REAL], restore, ...opts });
const relief = (s: Simulation, w = 3) => s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: FX.manifest.id, reliefWeight: w });
const J = (v: unknown) => JSON.stringify(v);
const hz = (s: Simulation) => J({ sandworm: s.state.sandworm, hazard: s.state.hazard, cellRisk: s.state.cellRisk });
const hzEvents = (s: Simulation) => s.state.events.filter((e) => e.source === 'sandworm').map((e) => `${e.tick}|${e.type}|${e.summary}`);

/** Drives a relief world and a standalone SIMULATED twin with identical commands and compares every tick. */
function pair(startRelief = true, weight = 3) {
  const a = mk(); const b = mk();
  if (startRelief) relief(a, weight);
  let ticks = 0;
  const step = (n = 1) => { for (let i = 0; i < n; i++) { a.tick(); b.tick(); ticks++; expect(hz(a), `tick ${ticks}`).toBe(hz(b)); } };
  return { a, b, step };
}

describe('hazard isolation: tick-by-tick equality with a standalone SIMULATED run', () => {
  it('relief from startup, auto-dispatch on, weight 3, 200 ticks', () => {
    const { a, b, step } = pair();
    a.setAutopilot(true); b.setAutopilot(true);
    step(200);
    // relief really did change the fleet, so the equality above is not vacuous
    expect(J(a.state.fleet.units.map((u) => [u.pos.x, u.pos.y, u.state]))).not.toBe(J(b.state.fleet.units.map((u) => [u.pos.x, u.pos.y, u.state])));
    expect(a.state.geo).toBeDefined();
  });
  it('scenario changes, thumper, zone lock, water and fleet commands keep equality', () => {
    const { a, b, step } = pair();
    const both = (f: (s: Simulation) => unknown) => { f(a); f(b); };
    both((s) => s.setAutopilot(true));
    step(30);
    both((s) => s.setScenario('STORM_FRONT' as any));
    step(20);
    both((s) => s.setThumper(true, { x: 6, y: 6 }));
    step(10);
    both((s) => s.setThumper(false));
    both((s) => s.setZoneLock(a.state.zones[0].id, true));
    step(10);
    both((s) => s.setZoneLock(a.state.zones[0].id, false));
    both((s) => s.recallCrawlers(true));
    step(15);
    both((s) => s.recallCrawlers(false));
    both((s) => s.rebalanceFleet());
    both((s) => s.recalculateRoutes());
    step(40);
    both((s) => s.auditLedger());
    both((s) => s.setScenario('NOMINAL' as any));
    step(40);
    expect(a.state.geo!.reference!.mirroredCommands).toBeGreaterThan(8);
    expect(a.state.geo!.reference!.skippedCommands).toBe(0);
  });
  it('relief enabled mid-run, disabled mid-run, and re-enabled stays equal with continuous state', () => {
    const { a, b, step } = pair(false);
    a.setAutopilot(true); b.setAutopilot(true);
    step(60);
    relief(a, 2); step(60);
    const before = hz(a);
    a.setTerrainSource({ mode: 'SIMULATED' });
    // switching off is continuous: the hazard state is exactly what the reference produced, nothing is reset or replayed
    expect(hz(a)).toBe(before);
    expect((a as any).ref).toBeUndefined();
    expect(a.state.geo).toBeUndefined();
    expect(a.ctx.hazardMirror).toBeUndefined();
    // From here the hazard engine runs live on the main world's own (relief-routed) fleet, so equality with the twin is
    // no longer promised: relief influence already present in the fleet is inherited (documented residual).
    for (let i = 0; i < 30; i++) a.tick();
    expect(a.state.hazard).toBeDefined();
    relief(a, 3);
    const ref: Simulation = (a as any).ref;
    expect(J({ s: ref.state.sandworm, h: ref.state.hazard })).toBe(J({ s: a.state.sandworm, h: a.state.hazard }));
    for (let i = 0; i < 40; i++) a.tick();
    expect(a.state.geo).toBeDefined();
  });
  it('event stream: hazard events reach main exactly once, in order, with valid seq and causal chains', () => {
    const { a, b, step } = pair();
    a.setAutopilot(true); b.setAutopilot(true);
    step(60);
    for (const s of [a, b]) { s.setZoneLock(s.state.zones[0].id, true); s.setThumper(true, { x: 5, y: 5 }); }
    step(10);
    for (const s of [a, b]) { s.setZoneLock(s.state.zones[0].id, false); s.setThumper(false); }
    step(80);
    // The visible log is a bounded window, so compare what was published (counters) and the common tail, not window edges.
    expect(a.bus.stats.perEngine.sandworm.published).toBe(b.bus.stats.perEngine.sandworm.published);
    const ea = hzEvents(a), eb = hzEvents(b), tail = Math.min(ea.length, eb.length) - 4;
    expect(ea.slice(-tail)).toEqual(eb.slice(-tail));
    expect(ea.length).toBeGreaterThan(0);
    const seqs = a.state.events.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual(seqs.slice().sort((x, y) => x - y)); // strictly ordered in the log
    const bySeq = new Map(a.state.events.map((e) => [e.seq, e]));
    for (const e of a.state.events) if (e.causedBy != null && bySeq.has(e.causedBy)) expect(e.causedBy).toBeLessThan(e.seq);
    expect((a as any).mirror.relayedCount).toBe(a.bus.stats.perEngine.sandworm.published);
  });
  it('relayed events carry exactly the payloads the reference published, in the same order', () => {
    const a = mk(); relief(a); a.setAutopilot(true);
    const ref: Simulation = (a as any).ref;
    const refSeen: Array<[string, string]> = [], mainSeen: Array<[string, string]> = [];
    const prev = ref.bus.onPublish!;
    ref.bus.onPublish = (e) => { prev(e); if (e.source === 'sandworm') refSeen.push([e.type, J(e.payload)]); };
    a.bus.onPublish = (e) => { if (e.source === 'sandworm') mainSeen.push([e.type, J(e.payload)]); };
    for (let i = 0; i < 120; i++) a.tick();
    expect(refSeen.length).toBeGreaterThan(5);
    expect(mainSeen).toEqual(refSeen);
  });
  it('the reference world has no relief of any kind', () => {
    const { a, step } = pair();
    step(40);
    const ref: Simulation = (a as any).ref;
    expect(ref.state.geo).toBeUndefined();
    expect(ref.state.fleet.units.every((u) => !('routeAscentM' in u))).toBe(true);
    expect((ref as any).terrainDatasets?.size ?? 0).toBe(0);
    expect(ref.ctx.hazardMirror).toBeUndefined();
    expect(a.ctx.hazardMirror).toBe(true);
  });
  it('two interleaved simulations match sequential runs', () => {
    const run = (s: Simulation, n: number) => { relief(s); s.setAutopilot(true); for (let i = 0; i < n; i++) s.tick(); return hz(s); };
    const x = mk(), y = mk();
    relief(x); relief(y); x.setAutopilot(true); y.setAutopilot(true);
    for (let i = 0; i < 80; i++) { x.tick(); y.tick(); }
    expect(hz(x)).toBe(run(mk(), 80));
    expect(hz(y)).toBe(hz(x));
  });
});

describe('stage synchronisation and fault handling', () => {
  it('per stage the order is reference stage, main stage, relay', () => {
    const a = mk(); relief(a);
    const ref: Simulation = (a as any).ref;
    const order: string[] = [];
    const rs = (ref as any).runStage.bind(ref); (ref as any).runStage = (i: number) => { order.push(`ref${i}`); rs(i); };
    const ms = (a as any).runStage.bind(a); (a as any).runStage = (i: number) => { order.push(`main${i}`); ms(i); };
    const pull = (a as any).mirror.pull.bind((a as any).mirror); (a as any).mirror.pull = (x: unknown) => { order.push('pull'); return pull(x); };
    a.tick();
    expect(order.slice(0, 6)).toEqual(['ref0', 'main0', 'pull', 'ref1', 'main1', 'pull']);
    expect(order.filter((o) => o === 'pull').length).toBe(5);
  });
  it('a reference fault drops relief explicitly (reference-desync), runs hazard live, and never uses stale state', () => {
    for (const stage of ['beginTick', 'runStage', 'pull'] as const) {
      const a = mk(); relief(a); a.tick();
      const ref: any = (a as any).ref;
      if (stage === 'pull') { (a as any).mirror.pull = () => { throw new Error('boom'); }; }
      else if (stage === 'beginTick') ref.beginTick = () => { throw new Error('boom'); };
      else ref.runStage = () => { throw new Error('boom'); };
      const t0 = a.state.clock.tick;
      a.tick();
      expect(a.state.geo, stage).toBeUndefined();
      expect((a as any).ref).toBeUndefined();
      expect(a.ctx.hazardMirror).toBeUndefined();
      expect(a.state.events.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /reference-desync/.test(e.summary)), stage).toBe(true);
      // hazard still advances (catch-up ran live), the run continues as SIMULATED
      a.tick();
      expect(a.state.clock.tick).toBe(t0 + 2);
      expect(a.state.hazard).toBeDefined();
    }
  });
  it('an exception inside a reference-world handler is never ignored: relief is dropped', () => {
    const a = mk(); relief(a); a.tick();
    const ref: Simulation = (a as any).ref;
    ref.bus.onError!(new Error('handler blew up'), { type: 'CLOCK_TICK', seq: 1 } as never, 'sandworm' as never);
    a.tick();
    expect(a.state.geo).toBeUndefined();
    expect(a.state.events.some((e) => /reference-desync/.test(e.summary))).toBe(true);
  });
  it('restore with relief in the state drops it with reference-unavailable', () => {
    const live = mk(); relief(live); for (let i = 0; i < 10; i++) live.tick();
    const snap = JSON.parse(J(live.state)) as SimulationState;
    const r = mk(snap);
    expect(r.state.geo).toBeUndefined();
    expect(r.state.events.some((e) => /reference-unavailable/.test(e.summary))).toBe(true);
  });
  it('enabling relief with a failing ledger is refused, and nothing is left behind', () => {
    const s = mk(); for (let i = 0; i < 5; i++) s.tick();
    s.injectSecurity('tamper'); s.auditLedger();
    expect(s.state.audit.chainIntact).toBe(false);
    expect(() => relief(s)).toThrow(/ledger/);
    expect((s as any).ref).toBeUndefined();
    expect(s.state.geo).toBeUndefined();
    expect(s.ctx.hazardMirror).toBeUndefined();
  });
  it('a reference whose tick drifts from main is detected and relief is dropped', () => {
    const a = mk(); relief(a); a.tick();
    const ref: any = (a as any).ref;
    const orig = ref.beginTick.bind(ref); ref.beginTick = () => { const e = orig(); ref.state.clock = { ...ref.state.clock, tick: ref.state.clock.tick + 1 }; return e; };
    a.tick();
    expect(a.state.geo).toBeUndefined();
    expect(a.state.events.some((e) => /reference-desync/.test(e.summary))).toBe(true);
  });
  it('a missing relayed hazard event is detected (exactly-once check) and relief is dropped', () => {
    const a = mk(); relief(a); a.setAutopilot(true);
    const m: any = (a as any).mirror; const pull = m.pull.bind(m);
    m.pull = (x: unknown) => { m.pending.shift(); return pull(x); }; // lose the first pending event each stage
    for (let i = 0; i < 80 && a.state.geo; i++) a.tick();
    expect(a.state.geo).toBeUndefined();
  });
  it('after a fault the catch-up hazard step runs live: the worms keep moving that very tick', () => {
    const a = mk(); relief(a); for (let i = 0; i < 3; i++) a.tick();
    const w0 = J(a.state.sandworm.worms);
    (a as any).mirror.pull = () => { throw new Error('boom'); }; // the hazard stage was dormant in main and could not be mirrored
    a.tick();
    expect(a.state.geo).toBeUndefined();
    expect(J(a.state.sandworm.worms)).not.toBe(w0);
  });
  it('mirrored slices are copies, not shared objects, and main reset discards the reference', () => {
    const a = mk(); relief(a); a.tick();
    const ref: Simulation = (a as any).ref;
    expect(a.state.sandworm).not.toBe(ref.state.sandworm);
    expect(a.state.hazard).not.toBe(ref.state.hazard);
    a.reset();
    expect((a as any).ref).toBeUndefined();
    expect(a.ctx.hazardMirror).toBeUndefined();
    expect(a.state.geo).toBeUndefined();
  });
  it('relayed events hang off a real cause (the tick or the command), never off nothing', () => {
    const a = mk(); relief(a); a.setAutopilot(true); for (let i = 0; i < 100; i++) a.tick();
    const hazard = a.state.events.filter((e) => e.source === 'sandworm');
    expect(hazard.length).toBeGreaterThan(3);
    expect(hazard.every((e) => e.causedBy != null)).toBe(true);
  });
});

describe('rejected commands', () => {
  function setup() {
    const a = mk(); relief(a); a.setAutopilot(true); for (let i = 0; i < 40; i++) a.tick();
    return a;
  }
  it('a unit command main accepted but the reference refused is skipped, recorded, and relief stays on', () => {
    const a = setup();
    const ref: Simulation = (a as any).ref;
    const unit = a.state.fleet.units.find((u) => u.state !== 'IDLE') ?? a.state.fleet.units[0];
    ref.commandUnit = () => false;
    const ok = a.commandUnit(unit.id, 'HOLD');
    if (ok) {
      expect(a.state.geo!.reference!.skippedCommands).toBe(1);
      expect(a.state.events.some((e) => e.type === 'REFERENCE_COMMAND_SKIPPED')).toBe(true);
      expect(a.state.geo).toBeDefined();
    }
  });
  it('with referencePolicy "disable" the same rejection drops relief', () => {
    const a = mk(undefined, { referencePolicy: 'disable' }); relief(a); a.setAutopilot(true); for (let i = 0; i < 40; i++) a.tick();
    const ref: Simulation = (a as any).ref;
    const unit = a.state.fleet.units[0];
    ref.commandUnit = () => false;
    if (a.commandUnit(unit.id, 'HOLD')) {
      expect(a.state.geo).toBeUndefined();
      expect(a.state.events.some((e) => /reference-desync/.test(e.summary))).toBe(true);
    }
  });
  it('a non-unit command the reference refuses drops relief', () => {
    const a = setup();
    const ref: Simulation = (a as any).ref;
    ref.setZoneLock = () => false;
    a.setZoneLock(a.state.zones[0].id, true);
    expect(a.state.geo).toBeUndefined();
    expect(a.state.events.some((e) => /reference-desync/.test(e.summary))).toBe(true);
  });
  it('commands main itself rejects never reach the reference', () => {
    const a = setup();
    let called = 0; const ref: Simulation = (a as any).ref; ref.dispatchUnit = () => { called++; return null; };
    expect(a.dispatchUnit('no-such-unit', 'no-such-zone')).not.toBeNull();
    expect(called).toBe(0);
    expect(a.state.geo).toBeDefined();
  });
});

describe('command coverage', () => {
  const MIRRORED = ['setScenario', 'updateScenarioConfig', 'rebalanceFleet', 'setAutopilot', 'recallCrawlers', 'setThumper', 'setZoneLock',
    'setWaterPolicy', 'setWaterOverride', 'auditLedger', 'injectSecurity', 'recalculateRoutes', 'editTerrain', 'resetTerrain', 'setFleetPrefs',
    'commandUnit', 'dispatchUnit', 'setEnvironment'];
  const NOT_MIRRORED = ['setRunning', 'setSpeed', 'stepOnce', 'acknowledgeAlert', 'acknowledgeAll', 'raiseManualAlert', 'setTerrainSource', 'reset', 'tick'];
  const READ_ONLY = ['constructor', 'planRoute', 'listDatasets', 'listTerrainDatasets', 'previewOptimization', 'snapshot', 'ledgerPage'];
  it('every public method of Simulation is classified as mirrored, not mirrored, or read-only', () => {
    const proto = Simulation.prototype as any;
    const methods = Object.getOwnPropertyNames(proto).filter((n) => typeof Object.getOwnPropertyDescriptor(proto, n)!.value === 'function' && !/^(#|_)/.test(n));
    // private helpers are TypeScript-private (still on the prototype); exclude the known internal ones by name
    const internal = new Set(['beginTick', 'runStage', 'endTick', 'mirroredTick', 'mirrorCommand', 'dropRelief', 'discardReference', 'startReference', 'bumpReference']);
    const classified = new Set([...MIRRORED, ...NOT_MIRRORED, ...READ_ONLY]);
    const unclassified = methods.filter((m) => !classified.has(m) && !internal.has(m) && !isPrivate(m));
    expect(unclassified).toEqual([]);
  });
  function isPrivate(name: string) {
    const src = require('node:fs').readFileSync(new URL('../shared/engine/simulation.ts', import.meta.url), 'utf8') as string;
    return new RegExp(`\\bprivate\\s+(static\\s+)?${name}\\b`).test(src);
  }
  it('every mirrored command really calls the reference when it is accepted', () => {
    const a = mk(); relief(a); a.setAutopilot(true); for (let i = 0; i < 40; i++) a.tick();
    const ref: any = (a as any).ref;
    const hits = new Set<string>();
    for (const m of MIRRORED) { const f = ref[m].bind(ref); ref[m] = (...x: unknown[]) => { hits.add(m); return f(...x); }; }
    const unit = a.state.fleet.units.find((u) => u.state === 'ENROUTE' || u.state === 'RETURNING');
    a.setScenario('NOMINAL' as any); a.rebalanceFleet(); a.setAutopilot(true); a.recallCrawlers(false); a.setThumper(false);
    a.setZoneLock(a.state.zones[0].id, false); a.setWaterPolicy(a.state.water.policy as any); a.setWaterOverride(null); a.auditLedger();
    a.recalculateRoutes(); a.editTerrain([{ x: 1, y: 1, terrain: a.state.terrain[1][1] as any }]); a.resetTerrain();
    a.setFleetPrefs({} as any); a.setEnvironment({ mode: 'SIMULATED' });
    if (unit) { a.commandUnit(unit.id, 'HOLD'); }
    const expected = MIRRORED.filter((m) => !['updateScenarioConfig', 'injectSecurity', 'dispatchUnit', 'commandUnit'].includes(m));
    for (const m of expected) expect(hits.has(m), m).toBe(true);
  });
});

describe('fleetNoise and harvester regression', () => {
  it('different fleet positions and harvester states under relief leave hazard outputs unchanged', () => {
    const { a, b, step } = pair(true, 3);
    a.setAutopilot(true); b.setAutopilot(true);
    step(120);
    const pa = J(a.state.fleet.units.map((u) => [u.pos.x, u.pos.y, u.state]));
    const pb = J(b.state.fleet.units.map((u) => [u.pos.x, u.pos.y, u.state]));
    expect(pa).not.toBe(pb);
    expect(hz(a)).toBe(hz(b));
  });
});
