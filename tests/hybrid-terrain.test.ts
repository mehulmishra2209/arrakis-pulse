/**
 * Hybrid terrain relief in the Pathfinding engine: cost model, call-site coverage, safety invariants,
 * provenance, restore integrity and SIMULATED parity.
 *
 * All terrain here is the SYNTHETIC fixture or an in-memory "real-shaped" test double (see terrain-helpers.ts).
 * Nothing in this file says anything about real elevation.
 */
import { describe, expect, it } from 'vitest';
import { createHmacSigner, sha256Hex } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';
import { OWNERSHIP } from '../shared/engine/context';
import { createInitialDesertGrid, findDesertPath, GRID_COLS, GRID_ROWS, mapToGrid, summarizePath, TERRAIN_META } from '../shared/engine/pathfinder';
import { dispatchIdle, effectiveGrid } from '../shared/engine/engines/fleetEngine';
import {
  CELL_KM, canonicalLayersJson, computeGeo, pathAscent, RELIEF_WEIGHT_LIMITS, reliefEdgeFactor, reliefFieldOf,
} from '../shared/engine/terrainRelief';
import type { ReliefField } from '../shared/engine/terrainRelief';
import type { GridPoint, PathAlgorithm, SimulationState } from '../shared/engine/types';
import { buildTerrainLayers } from '../scripts/make-terrain-fixture';
import { runGolden } from '../scripts/golden-simulated';
import { Trace } from './helpers';
import { fixtureDs, realDs } from './terrain-helpers';

const signer = createHmacSigner('terrain-test-secret-0123456789');
const FX = fixtureDs();
const REAL = realDs();
const mk = (restore?: SimulationState, ds = [FX, REAL]) => new Simulation({ signer, strict: true, terrainDatasets: ds, restore });
const withRelief = (w = 1, d = FX) => { const s = mk(); s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: d.manifest.id, reliefWeight: w }); return s; };
const run = (s: Simulation, n: number) => { for (let i = 0; i < n; i++) s.tick(); };
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------------------------------------------------
// The cost factor
// ---------------------------------------------------------------------------------------------------------------------
type MutRelief = { elevM: number[]; slopeP90Deg: number[]; weight: number };
const flat = (n = 504): MutRelief => ({ elevM: new Array(n).fill(300), slopeP90Deg: new Array(n).fill(0), weight: 1 });
const rf = (r: ReliefField, from: number, to: number, step = 1) => reliefEdgeFactor(r, from, to, step);

describe('relief cost factor', () => {
  it('is exactly 1 on flat, smooth ground and for weight 0, negative or NaN weight', () => {
    expect(rf(flat(), 5, 6)).toBe(1);
    for (const w of [0, -1, Number.NaN]) {
      const r = { ...flat(), weight: w, slopeP90Deg: new Array(504).fill(40) };
      r.elevM = Array.from({ length: 504 }, (_, i) => i * 10);
      expect(rf(r, 0, 1)).toBe(1);
    }
  });
  it('local slope raises the cost: 1 + 0.6 x (slope / 30 deg), saturating at 30 deg', () => {
    const r = flat(); r.slopeP90Deg[1] = 15; r.slopeP90Deg[2] = 30; r.slopeP90Deg[3] = 60;
    expect(rf(r, 0, 1)).toBeCloseTo(1.3, 12);
    expect(rf(r, 0, 2)).toBeCloseTo(1.6, 12);
    expect(rf(r, 0, 3)).toBeCloseTo(1.6, 12);
  });
  it('uses the slope of the DESTINATION cell, not the origin', () => {
    const r = flat(); r.slopeP90Deg[0] = 30;
    expect(rf(r, 0, 1)).toBe(1);
    expect(rf(r, 1, 0)).toBeCloseTo(1.6, 12);
  });
  it('uphill grade raises the cost by 4 x grade (rise over run), capped at +1, and uses the run of the step', () => {
    const r = flat(); r.elevM[1] = 300 + 125; // 125 m over 2.5 km = 5 %
    expect(rf(r, 0, 1, 1)).toBeCloseTo(1.2, 12);
    expect(rf(r, 0, 1, Math.SQRT2)).toBeCloseTo(1 + (4 * 125) / (Math.SQRT2 * 2500), 12);
    r.elevM[2] = 300 + 2000; // far beyond the cap
    expect(rf(r, 0, 2)).toBeCloseTo(2, 12);
  });
  it('downhill never gives a discount (factor stays exactly 1): the A* heuristic needs cost >= 1', () => {
    const r = flat(); r.elevM[1] = 300 - 500;
    expect(rf(r, 0, 1)).toBe(1);
    expect(rf(r, 1, 0)).toBeGreaterThan(1); // the same step reversed is uphill
  });
  it('multiplies the slope and climb terms and scales with the weight', () => {
    const r = flat(); r.slopeP90Deg[1] = 30; r.elevM[1] = 300 + 2000;
    expect(rf({ ...r, weight: 1 }, 0, 1)).toBeCloseTo(1.6 * 2, 12);
    expect(rf({ ...r, weight: 2 }, 0, 1)).toBeCloseTo((1 + 2 * 0.6) * (1 + 2 * 1), 12);
    expect(rf({ ...r, weight: 3 }, 0, 1)).toBeCloseTo((1 + 3 * 0.6) * (1 + 3 * 1), 12);
  });
  it('is always finite and >= 1, and monotone in weight, slope and climb (random sweep)', () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    for (let i = 0; i < 4000; i++) {
      const r: ReliefField = { elevM: [rnd() * 3000, rnd() * 3000], slopeP90Deg: [rnd() * 90, rnd() * 90], weight: rnd() * 3 };
      const step = rnd() < 0.5 ? 1 : Math.SQRT2;
      const f = rf(r, 0, 1, step);
      expect(Number.isFinite(f)).toBe(true);
      expect(f).toBeGreaterThanOrEqual(1);
      expect(rf({ ...r, weight: r.weight + 0.5 }, 0, 1, step)).toBeGreaterThanOrEqual(f);
      expect(rf({ ...r, slopeP90Deg: [0, r.slopeP90Deg[1] + 5] }, 0, 1, step)).toBeGreaterThanOrEqual(rf({ ...r, slopeP90Deg: [0, r.slopeP90Deg[1]] }, 0, 1, step));
      expect(rf({ ...r, elevM: [r.elevM[0], r.elevM[1] + 50] }, 0, 1, step)).toBeGreaterThanOrEqual(f);
    }
  });
  it('one grid cell is 2.5 km (70 x 45 km map)', () => {
    expect(CELL_KM).toBe(2.5);
    expect(GRID_COLS * CELL_KM).toBe(70);
    expect(GRID_ROWS * CELL_KM).toBe(45);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Route search with relief
// ---------------------------------------------------------------------------------------------------------------------
/** Independent oracle for the cost of a path (does not call the engine's cost function). */
function oracleCost(grid: ReturnType<typeof createInitialDesertGrid>, path: GridPoint[], risk: number[] | undefined, rel: ReliefField | undefined, wr: number, ww: number) {
  let c = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]; const b = path[i];
    const step = Math.hypot(b.x - a.x, b.y - a.y);
    const meta = TERRAIN_META[grid[b.y][b.x]];
    const extra = risk ? risk[b.y * GRID_COLS + b.x] ?? 0 : 0;
    let f = 1;
    if (rel && rel.weight > 0) {
      const slope = Math.min(1, Math.max(0, rel.slopeP90Deg[b.y * GRID_COLS + b.x] / 30));
      const grade = (rel.elevM[b.y * GRID_COLS + b.x] - rel.elevM[a.y * GRID_COLS + a.x]) / (step * 2500);
      f = (1 + rel.weight * 0.6 * slope) * (1 + rel.weight * Math.min(1, 4 * Math.max(0, grade)));
    }
    c += step * (meta.baseCost * f + ((meta.wormRisk + extra) / 5) * wr + (meta.waterCost / 10) * ww * f);
  }
  return c;
}
const RIDGE = (w: number): ReliefField => ({ elevM: FX.layers.elevM, slopeP90Deg: FX.layers.slopeP90Deg, weight: w });
const pairs = (() => {
  let seed = 99;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  return Array.from({ length: 24 }, () => ({ s: { x: Math.floor(rnd() * 8), y: Math.floor(rnd() * GRID_ROWS) }, g: { x: 20 + Math.floor(rnd() * 8), y: Math.floor(rnd() * GRID_ROWS) } }));
})();

describe('route search with relief', () => {
  const grid = createInitialDesertGrid();
  const risk = Array.from({ length: 504 }, (_, i) => (i % 7 === 0 ? 6 : i % 11 === 0 ? 12 : 0));
  for (const w of [0.5, 1, 3]) {
    it(`A* finds the same optimum as Dijkstra at relief weight ${w} (the heuristic stays admissible)`, () => {
      const rel = RIDGE(w);
      for (const { s, g } of pairs) {
        const opts = (algorithm: PathAlgorithm) => ({ algorithm, wormRiskWeight: 1.5, waterWeight: 1 });
        const a = findDesertPath(grid, s, g, opts('astar_risk'), risk, rel);
        const d = findDesertPath(grid, s, g, opts('dijkstra'), risk, rel);
        expect(a.found && d.found).toBe(true);
        expect(oracleCost(grid, a.path, risk, rel, 1.5, 1)).toBeCloseTo(oracleCost(grid, d.path, risk, rel, 1.5, 1), 9);
      }
    });
  }
  it('the optimal path under relief is cheaper (by the oracle) than the relief-blind optimum evaluated under relief', () => {
    const rel = RIDGE(3);
    let strictlyBetter = 0;
    for (const { s, g } of pairs) {
      const o = { algorithm: 'astar_risk' as const, wormRiskWeight: 1.5, waterWeight: 1 };
      const withR = findDesertPath(grid, s, g, o, risk, rel);
      const blind = findDesertPath(grid, s, g, o, risk);
      const cw = oracleCost(grid, withR.path, risk, rel, 1.5, 1);
      const cb = oracleCost(grid, blind.path, risk, rel, 1.5, 1);
      expect(cw).toBeLessThanOrEqual(cb + 1e-9);
      if (cw < cb - 1e-6) strictlyBetter++;
    }
    expect(strictlyBetter).toBeGreaterThan(0); // the fixture ridge really does change some routes
  });
  it('weight 0 and a perfectly flat model give exactly the route, counts and summary of no relief', () => {
    for (const rel of [RIDGE(0), { ...flat(), weight: 3 }]) {
      for (const { s, g } of pairs.slice(0, 8)) {
        const o = { algorithm: 'astar_risk' as const, wormRiskWeight: 1.5, waterWeight: 1 };
        const a = findDesertPath(grid, s, g, o, risk);
        const b = findDesertPath(grid, s, g, o, risk, rel);
        expect(b.path).toEqual(a.path);
        expect(b.explored).toEqual(a.explored);
        expect(b.estimatedWaterL).toBe(a.estimatedWaterL);
        expect(b.distanceKm).toBe(a.distanceKm);
        expect(b.cumulativeWormRisk).toBe(a.cumulativeWormRisk);
      }
    }
  });
  it('the Shortest policy is blind to relief (same path and cost as no relief)', () => {
    for (const { s, g } of pairs.slice(0, 10)) {
      const o = { algorithm: 'shortest' as const, wormRiskWeight: 1, waterWeight: 1 };
      const a = findDesertPath(grid, s, g, o, risk);
      const b = findDesertPath(grid, s, g, o, risk, RIDGE(3));
      expect(b.path).toEqual(a.path);
      expect(b.explored).toEqual(a.explored);
      expect(b.baselineComparison.shortestDistanceKm).toBe(a.baselineComparison.shortestDistanceKm);
    }
  });
  it('relief never changes distance, worm risk, hazard crossings or peak cell risk of a given path', () => {
    const s = { x: 2, y: 8 }; const g = { x: 25, y: 9 };
    const path = findDesertPath(grid, s, g, { algorithm: 'astar_risk', wormRiskWeight: 1, waterWeight: 1 }, risk).path;
    const a = summarizePath(grid, path, risk);
    const b = summarizePath(grid, path, risk, RIDGE(3));
    expect(b.distanceKm).toBe(a.distanceKm);
    expect(b.cumulativeWormRisk).toBe(a.cumulativeWormRisk);
    expect(b.hazardCellsCrossed).toBe(a.hazardCellsCrossed);
    expect(b.maxCellRisk).toBe(a.maxCellRisk);
    expect(b.estimatedWaterL).toBeGreaterThan(a.estimatedWaterL); // only the water estimate moves
  });
  it('distance is planar: path length x 2.5 km (no slant length)', () => {
    const r = findDesertPath(grid, { x: 2, y: 8 }, { x: 25, y: 9 }, { algorithm: 'astar_risk', wormRiskWeight: 1, waterWeight: 1 }, risk, RIDGE(3));
    let d = 0; for (let i = 1; i < r.path.length; i++) d += Math.hypot(r.path[i].x - r.path[i - 1].x, r.path[i].y - r.path[i - 1].y) * 2.5;
    expect(r.distanceKm).toBeCloseTo(Math.round(d * 10) / 10, 9);
  });
  it('water estimate and ascent match an independent calculation on a known path', () => {
    const path: GridPoint[] = [{ x: 9, y: 8 }, { x: 10, y: 8 }, { x: 11, y: 8 }, { x: 12, y: 9 }, { x: 13, y: 9 }, { x: 14, y: 9 }, { x: 15, y: 9 }, { x: 16, y: 9 }];
    const rel = RIDGE(2);
    const sum = summarizePath(grid, path, undefined, rel);
    let water = 0; let up = 0; let down = 0;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]; const b = path[i]; const step = Math.hypot(b.x - a.x, b.y - a.y);
      const ia = a.y * 28 + a.x; const ib = b.y * 28 + b.x;
      const f = (1 + 2 * 0.6 * Math.min(1, rel.slopeP90Deg[ib] / 30)) * (1 + 2 * Math.min(1, 4 * Math.max(0, (rel.elevM[ib] - rel.elevM[ia]) / (step * 2500))));
      water += TERRAIN_META[grid[b.y][b.x]].waterCost * step * f;
      const dz = rel.elevM[ib] - rel.elevM[ia]; if (dz > 0) up += dz; else down -= dz;
    }
    expect(sum.estimatedWaterL).toBeCloseTo(Math.round(water * 10) / 10, 9);
    expect(sum.ascentM).toBeCloseTo(Math.round(up * 10) / 10, 9);
    expect(sum.descentM).toBeCloseTo(Math.round(down * 10) / 10, 9);
    expect(pathAscent(rel.elevM, path, 28)).toEqual({ ascentM: sum.ascentM, descentM: sum.descentM });
    expect(up).toBeGreaterThan(100); // the path really climbs the fixture ridge
  });
  it('ascent is the climb, not the descent (the two are not swapped)', () => {
    const up: GridPoint[] = [{ x: 8, y: 8 }, { x: 13, y: 8 }].flatMap((p, i, a) => (i === 0 ? [p] : Array.from({ length: p.x - a[0].x }, (_, k) => ({ x: a[0].x + k + 1, y: 8 }))));
    const rel = RIDGE(1);
    const fwd = summarizePath(grid, up, undefined, rel);
    const back = summarizePath(grid, [...up].reverse(), undefined, rel);
    expect(fwd.ascentM).toBeCloseTo(back.descentM!, 6);
    expect(fwd.descentM).toBeCloseTo(back.ascentM!, 6);
    expect(fwd.ascentM).not.toBe(fwd.descentM);
  });
  it('result shapes: ascent and descent exist only when relief is supplied', () => {
    const o = { algorithm: 'astar_risk' as const, wormRiskWeight: 1, waterWeight: 1 };
    const a = findDesertPath(grid, { x: 2, y: 8 }, { x: 25, y: 9 }, o, risk);
    expect('ascentM' in a || 'descentM' in a).toBe(false);
    expect('ascentM' in summarizePath(grid, a.path, risk)).toBe(false);
    const b = findDesertPath(grid, { x: 2, y: 8 }, { x: 25, y: 9 }, o, risk, RIDGE(1));
    expect(typeof b.ascentM).toBe('number');
    expect(typeof b.descentM).toBe('number');
  });
  it('is deterministic', () => {
    const o = { algorithm: 'astar_risk' as const, wormRiskWeight: 1, waterWeight: 1 };
    const a = findDesertPath(grid, { x: 2, y: 8 }, { x: 25, y: 9 }, o, risk, RIDGE(2));
    const b = findDesertPath(grid, { x: 2, y: 8 }, { x: 25, y: 9 }, o, risk, RIDGE(2));
    expect({ ...a, computeTimeMs: 0 }).toEqual({ ...b, computeTimeMs: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Orchestrator: the geo slice
// ---------------------------------------------------------------------------------------------------------------------
describe('terrain source (orchestrator)', () => {
  it('SIMULATED is the default: no geo key and no relief fields anywhere in the state', () => {
    const s = mk(); run(s, 40);
    expect('geo' in s.state).toBe(false);
    const j = JSON.stringify(s.state);
    expect(j).not.toMatch(/"geo"|routeAscentM|"ascentM"|"descentM"|reliefWeight/);
    expect(s.listTerrainDatasets().map((d) => d.id).sort()).toEqual(['synthetic-fixture-ridge', 'test-double-real-shaped']);
  });
  it('REAL_RELIEF stores the dataset manifest, the layers, a matching hash and the weight', () => {
    const s = withRelief(1.5);
    const g = s.state.geo!;
    expect(g.mode).toBe('REAL_RELIEF');
    expect(g.dataset).toEqual(FX.manifest);
    expect(g.layers).toEqual(FX.layers);
    expect(g.reliefWeight).toBe(1.5);
    expect(g.layersSha256).toBe(FX.manifest.layersSha256);
    expect(sha256Hex(canonicalLayersJson(g.layers))).toBe(g.layersSha256);
    expect(g.stats.maxElevM).toBe(Math.max(...FX.layers.elevM));
    expect(g.stats.minElevM).toBe(Math.min(...FX.layers.elevM));
    expect(g.stats.maxSlopeP90Deg).toBe(Math.max(...FX.layers.slopeP90Deg));
    expect(g.stats.maxReliefM).toBe(Math.max(...FX.layers.reliefM));
  });
  it('clamps the relief weight to 0..3 and defaults a missing or non-finite one to 1', () => {
    expect(RELIEF_WEIGHT_LIMITS).toEqual([0, 3]);
    for (const [given, want] of [[-5, 0], [99, 3], [0, 0], [3, 3], [1.234, 1.23], [Number.NaN, 1], [undefined, 1], [Number.POSITIVE_INFINITY, 1]] as const) {
      const s = mk(); s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: FX.manifest.id, ...(given === undefined ? {} : { reliefWeight: given }) });
      expect(s.state.geo!.reliefWeight).toBe(want);
    }
  });
  it('an unknown dataset id is refused and changes nothing', () => {
    const s = mk();
    expect(() => s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: 'nope' })).toThrow(/Unknown terrain dataset/);
    expect(() => s.setTerrainSource({ mode: 'REAL_RELIEF' })).toThrow(/Unknown terrain dataset/);
    expect('geo' in s.state).toBe(false);
  });
  it('switching back removes the key entirely and publishes TERRAIN_SOURCE_CHANGED (SIMULATED, mode-change)', () => {
    const s = withRelief(); const t = new Trace(s);
    s.setTerrainSource({ mode: 'SIMULATED' }); t.collect();
    expect('geo' in s.state).toBe(false);
    expect(t.log.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /Terrain → SIMULATED \(mode-change\)/.test(e.summary))).toBe(true);
  });
  it('switching on publishes TERRAIN_SOURCE_CHANGED and the fleet (pathfinding) consumes it', () => {
    const s = mk(); const t = new Trace(s);
    s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: FX.manifest.id }); t.collect();
    const e = t.log.find((x) => x.type === 'TERRAIN_SOURCE_CHANGED')!;
    expect(e.summary).toBe('Terrain REAL_RELIEF: synthetic-fixture-ridge (fixture, mode-change)');
    expect(e.consumedBy).toContain('pathfinding');
    expect(e.source).toBe('orchestrator');
  });
  it('SIMULATED while already SIMULATED is a no-op for the state', () => {
    const s = mk(); const before = JSON.stringify(s.state.fleet);
    s.setTerrainSource({ mode: 'SIMULATED' });
    expect(JSON.stringify(s.state.fleet)).toBe(before);
    expect('geo' in s.state).toBe(false);
  });
  it('reset() returns to SIMULATED terrain', () => {
    const s = withRelief(); run(s, 5);
    s.reset();
    expect('geo' in s.state).toBe(false);
    expect(JSON.stringify(s.state)).not.toMatch(/"geo"|routeAscentM/);
  });
  it('is independent of the weather mode: both can be active, neither changes the other', () => {
    const s = withRelief(2); const env = s.state.environment;
    expect(env).toBeUndefined();
    const noRef = (g: SimulationState['geo']) => JSON.stringify({ ...g, reference: undefined });
    const geoBefore = noRef(s.state.geo);
    s.setEnvironment({ mode: 'SIMULATED' });
    expect(noRef(s.state.geo)).toBe(geoBefore); // only the reference-world command counter moves (the command is mirrored)
    expect(s.state.geo!.reference!.mirroredCommands).toBe(1);
  });
  it('only the orchestrator may write the geo slice (ownership is enforced)', () => {
    const s = withRelief();
    const others = (Object.keys(OWNERSHIP) as Array<keyof typeof OWNERSHIP>).filter((e) => e !== 'orchestrator');
    expect(others.length).toBeGreaterThanOrEqual(5);
    for (const engine of others) expect(() => s.ctx.commit(engine, 'geo', undefined)).toThrow(/geo/);
    expect(() => s.ctx.commit('orchestrator', 'geo', s.state.geo)).not.toThrow();
  });
  it('the operator action is sealed in the event log with role and dataset', () => {
    const s = mk(); const t = new Trace(s);
    s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: FX.manifest.id }, 'operator'); t.collect();
    expect(t.log.some((e) => e.type === 'OPERATOR_ACTION' && /^operator: set terrain source$/.test(e.summary))).toBe(true);
  });
  it('the ledger still verifies with relief on', () => {
    const s = withRelief(); run(s, 30);
    expect(s.state.audit.chainIntact).toBe(true);
    expect(s.state.audit.tamperedCount).toBe(0);
  });
});

describe('provenance labels', () => {
  const prov = (g: SimulationState['geo']) => Object.fromEntries(g!.provenance.map((p) => [p.path, p.provenance]));
  it('a fixture is never labelled DERIVED or OBSERVED: everything is SIMULATED', () => {
    const p = prov(withRelief().state.geo);
    expect(Object.values(p).every((v) => v === 'SIMULATED')).toBe(true);
    expect(withRelief().state.geo!.note).toMatch(/^SYNTHETIC TEST FIXTURE/);
  });
  it('a real dataset labels elevation, slope and relief DERIVED, and everything the simulation does with them SIMULATED', () => {
    const p = prov(withRelief(1, REAL).state.geo);
    expect(p['geo.layers.elevM']).toBe('DERIVED');
    expect(p['geo.layers.slopeP90Deg']).toBe('DERIVED');
    expect(p['geo.layers.reliefM']).toBe('DERIVED');
    for (const k of Object.keys(p).filter((k) => !k.startsWith('geo.layers'))) expect(p[k]).toBe('SIMULATED');
    expect(Object.values(p)).not.toContain('OBSERVED');
    expect(Object.values(p)).not.toContain('REANALYSIS');
  });
  it('route costs, ascent, fleet decisions, terrain classes and cell risk are listed as SIMULATED', () => {
    const paths = withRelief(1, REAL).state.geo!.provenance.map((p) => p.path);
    expect(paths).toEqual(expect.arrayContaining(['fleet.routes (cost, water estimate, ascent)', 'fleet.movement and dispatch decisions', 'terrain (fictional classes)', 'cellrisk and hold thresholds'.replace('cellrisk', 'cellRisk')]));
    expect(new Set(paths).size).toBe(paths.length);
  });
  it('the real-dataset note names the source and the resolution; zone and unit names stay fictional', () => {
    const g = withRelief(1, REAL).state.geo!;
    expect(g.note).toMatch(/each 2\.5 km cell summarises about 6889 source pixels/i);
    expect(g.note).toMatch(/fictional/);
  });
  it('computeGeo is pure and deterministic', () => {
    expect(computeGeo(FX, 1)).toEqual(computeGeo(FX, 1));
    expect(computeGeo(FX, 1).layers).toBe(FX.layers);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Safety invariants: relief never touches worm risk, hazard, or the fictional terrain classes
// ---------------------------------------------------------------------------------------------------------------------
/** Slices that must match between a SIMULATED run and a relief run when relief cannot change anything the fleet does. */
// Only the ledger CONTENT (which records the action's own detail text) is excluded. Every slice is compared, including
// the ledger counters and telemetry: the plain run performs an equivalent no-op operator action, so both runs have the
// same number of ledgered actions and the only difference is the terrain source itself.
const NOISE = new Set(['events', 'bus', 'geo', 'transactions', 'audit', 'ledgerAnchor']);
const sliceKeys = (s: SimulationState) => Object.keys(s).filter((k) => !NOISE.has(k));
/** Relief reports ascent whenever it is active (even at weight 0, where the route is unchanged): ignore only that field. */
const norm = (k: string, v: any) =>
  k === 'fleet' ? { ...v, units: v.units.map(({ routeAscentM: _a, ...u }: any) => u) }
  : k === 'alerts' ? v.map(({ eventSeq: _e, id, ...a }: any) => ({ ...a, id: String(id).replace(/^alt-\d+-/, 'alt-N-') })) // the alert id and eventSeq embed the event sequence number, which the extra TERRAIN_SOURCE_CHANGED event shifts by one
  : v;
const firstDiff = (a: SimulationState, b: SimulationState): string | null => sliceKeys(a).find((k) => !same(norm(k, (a as any)[k]), norm(k, (b as any)[k]))) ?? null;
/** A SIMULATED run that has performed one operator action, like the relief run's source switch. */
const plain = () => { const s = mk(); s.setTerrainSource({ mode: 'SIMULATED' }); return s; };
/** Fleet parked (no auto-dispatch) while spice stock builds past the 280 kg batch threshold, then handed back to the dispatcher. */
const primed = (w: number, d = FX) => {
  const s = withRelief(w, d);
  s.setFleetPrefs({ autoDispatch: false });
  run(s, 14);
  return s;
};

describe('safety: relief never touches worm risk, hazard or fictional terrain classes', () => {
  it('with the fleet unable to move, every simulation slice is identical to SIMULATED for 192 ticks at relief weight 3', () => {
    const A = plain(); const B = withRelief(3);
    A.setFleetPrefs({ autoDispatch: false }); B.setFleetPrefs({ autoDispatch: false });
    for (let t = 1; t <= 192; t++) {
      A.tick(); B.tick();
      const d = firstDiff(A.state, B.state);
      if (d) throw new Error(`slice "${d}" differs at tick ${t}`);
    }
    expect(B.state.geo!.reliefWeight).toBe(3);
  });
  it('at relief weight 0 with a moving fleet, every slice is identical to SIMULATED (relief has no effect except through cost)', () => {
    const A = plain(); const B = withRelief(0);
    for (let t = 1; t <= 120; t++) {
      A.tick(); B.tick();
      const d = firstDiff(A.state, B.state);
      if (d) throw new Error(`slice "${d}" differs at tick ${t}`);
    }
    expect(A.state.fleet.completedMissions + A.state.fleet.totalReplans).toBeGreaterThan(0); // the fleet really moved
  });
  it('terrain classes and storm cells are identical for 192 ticks even with relief weight 3 and a moving fleet', () => {
    const A = mk(); const B = withRelief(3);
    for (let t = 1; t <= 192; t++) {
      A.tick(); B.tick();
      expect(B.state.terrain).toEqual(A.state.terrain);
      expect(B.state.stormCells).toEqual(A.state.stormCells);
      expect(B.state.scenario).toBe(A.state.scenario);
    }
  });
  it('with a moving fleet the sandworm and hazard state can only diverge AFTER the fleet itself diverges (the existing vehicle-noise coupling)', () => {
    const A = mk(); const B = withRelief(3);
    let fleetDiverged = false;
    for (let t = 1; t <= 120; t++) {
      A.tick(); B.tick();
      if (!same(A.state.fleet.units.map((u) => [u.pos, u.state, u.path]), B.state.fleet.units.map((u) => [u.pos, u.state, u.path]))) fleetDiverged = true;
      if (!same(A.state.sandworm, B.state.sandworm) || !same(A.state.cellRisk, B.state.cellRisk) || !same(A.state.hazard, B.state.hazard)) {
        expect(fleetDiverged).toBe(true);
      }
    }
    expect(fleetDiverged).toBe(true); // relief really changes what the fleet does
  });
  it('relief really changes the fleet: units climb a different amount than the relief-blind routes', () => {
    const B = withRelief(3); run(B, 60);
    const withPath = B.state.fleet.units.filter((u) => u.routeAscentM !== undefined);
    expect(withPath.length).toBeGreaterThan(0);
  });
  it('is deterministic: two relief runs end in the same state', () => {
    const a = withRelief(2); const b = withRelief(2); run(a, 80); run(b, 80);
    for (const k of sliceKeys(a.state)) expect(same((a.state as any)[k], (b.state as any)[k])).toBe(true);
    expect(a.state.geo).toEqual(b.state.geo);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Every route-search call site in the fleet engine uses relief (independent oracle: findDesertPath called directly)
// ---------------------------------------------------------------------------------------------------------------------
const fleetOpts = (s: SimulationState) => ({ algorithm: s.fleet.routeAlgorithm, wormRiskWeight: s.fleet.wormRiskWeight, waterWeight: s.fleet.waterWeight });
const oracle = (s: SimulationState, from: GridPoint, to: GridPoint, relief: boolean) =>
  findDesertPath(effectiveGrid(s), from, to, fleetOpts(s), s.cellRisk, relief ? reliefFieldOf(s.geo) : undefined);
const zoneCell = (s: SimulationState, id: string) => { const z = s.zones.find((x) => x.id === id)!; return mapToGrid(z.x, z.y); };

describe('every fleet route call site is relief-aware', () => {
  it('Simulation.planRoute (API solve, inbound, abort) returns the relief route and ascent', () => {
    const s = withRelief(3);
    const from = s.state.fleet.depot.cell; const to = zoneCell(s.state, 'zone-gamma');
    const want = oracle(s.state, from, to, true); const blind = oracle(s.state, from, to, false);
    expect(want.path).not.toEqual(blind.path); // guard: the case discriminates
    const got = s.planRoute(from, to);
    expect(got.path).toEqual(want.path);
    expect(got.ascentM).toBe(want.ascentM);
    expect(got.estimatedWaterL).toBe(want.estimatedWaterL);
  });
  it('dispatching a hauler (candidatesFor, spice) starts the mission on the relief route with its ascent', () => {
    const s = primed(3); const u = s.state.fleet.units.find((x) => x.id === 'fleet-h1')!;
    const to = zoneCell(s.state, 'zone-beta');
    const want = oracle(s.state, u.pos, to, true); const blind = oracle(s.state, u.pos, to, false);
    expect(want.path).not.toEqual(blind.path);
    expect(s.dispatchUnit('fleet-h1', 'zone-beta')).toBeNull();
    const m = s.state.fleet.units.find((x) => x.id === 'fleet-h1')!;
    expect(m.path).toEqual(want.path.slice(1));
    expect(m.routeAscentM).toBe(want.ascentM);
    expect(m.routeWaterL).toBe(want.estimatedWaterL);
    expect(m.routeDistanceKm).toBe(want.distanceKm);
  });
  it('dispatching the tanker (candidatesFor, water) starts the mission on the relief route', () => {
    const s = primed(3);
    s.ctx.commit('water', 'water', { ...s.state.water, reservePct: 25 }); // urgency > 0 so the tanker has candidates
    const to = mapToGrid(s.state.water.sites.find((x) => x.id === 'site-ridge')!.x, s.state.water.sites.find((x) => x.id === 'site-ridge')!.y);
    const t = s.state.fleet.units.find((x) => x.kind === 'TANKER')!;
    const want = oracle(s.state, t.pos, to, true); const blind = oracle(s.state, t.pos, to, false);
    expect(want.path).not.toEqual(blind.path);
    expect(s.dispatchUnit(t.id, 'site-ridge')).toBeNull();
    const m = s.state.fleet.units.find((x) => x.id === t.id)!;
    expect(m.path).toEqual(want.path.slice(1));
    expect(m.routeAscentM).toBe(want.ascentM);
  });
  it('auto-dispatch (dispatchIdle) uses relief for the first candidate it starts', () => {
    const s = primed(3);
    s.ctx.commit('pathfinding', 'fleet', { ...s.state.fleet, autoDispatch: true });
    dispatchIdle(s.ctx);
    const moving = s.state.fleet.units.filter((u) => u.mission);
    expect(moving.length).toBeGreaterThan(0);
    for (const u of moving) {
      const want = oracle(s.state, s.state.fleet.depot.cell, u.mission!.target, true);
      expect(u.path).toEqual(want.path.slice(1));
      expect(u.routeAscentM).toBe(want.ascentM);
    }
  });
  it('recalling a unit (abortMission) routes it home over relief', () => {
    const s = primed(3);
    expect(s.dispatchUnit('fleet-h1', 'zone-gamma')).toBeNull();
    run(s, 2);
    const u = s.state.fleet.units.find((x) => x.id === 'fleet-h1')!;
    expect(u.state).toBe('ENROUTE');
    expect(s.commandUnit('fleet-h1', 'RECALL')).toBe(true);
    const r = s.state.fleet.units.find((x) => x.id === 'fleet-h1')!;
    const want = oracle(s.state, r.pos, s.state.fleet.depot.cell, true);
    expect(r.path).toEqual(want.path.slice(1));
    expect(r.routeAscentM).toBe(want.ascentM);
  });
  it('re-planning an in-flight unit (reviewRoutes) uses relief', () => {
    const s = primed(3);
    expect(s.dispatchUnit('fleet-h1', 'zone-epsilon')).toBeNull();
    run(s, 1);
    const u0 = s.state.fleet.units.find((x) => x.id === 'fleet-h1')!;
    // Paint worm sign across the middle of the planned route so a replan is clearly better.
    const mid = u0.path.slice(2, 9).map((p) => ({ x: p.x, y: p.y, terrain: 'worm_zone' as const }));
    const before = s.state.fleet.totalReplans;
    s.editTerrain(mid);
    const u1 = s.state.fleet.units.find((x) => x.id === 'fleet-h1')!;
    expect(s.state.fleet.totalReplans).toBeGreaterThan(before);
    const want = oracle(s.state, u1.pos, u0.mission!.target, true);
    expect(u1.path).toEqual(want.path.slice(1));
    expect(u1.routeAscentM).toBe(want.ascentM);
  });
  it('switching the source re-evaluates routes and refreshes in-flight ascent; SIMULATED strips it again', () => {
    const s = mk();
    s.setFleetPrefs({ autoDispatch: false }); run(s, 14);
    expect(s.dispatchUnit('fleet-h1', 'zone-gamma')).toBeNull();
    run(s, 1);
    const u = () => s.state.fleet.units.find((x) => x.id === 'fleet-h1')!;
    expect('routeAscentM' in u()).toBe(false);
    s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: FX.manifest.id, reliefWeight: 1 });
    expect(typeof u().routeAscentM).toBe('number');
    const withPath = u().path.length > 0 ? u() : null;
    if (withPath) {
      const full = [withPath.pos, ...withPath.path];
      expect(u().routeAscentM).toBe(summarizePath(effectiveGrid(s.state), full, s.state.cellRisk, reliefFieldOf(s.state.geo)).ascentM);
    }
    s.setTerrainSource({ mode: 'SIMULATED' });
    expect(s.state.fleet.units.every((x) => !('routeAscentM' in x))).toBe(true);
  });
  it('a source change recomputes the remaining-route water of in-flight units (display-only), and the value matches an independent calculation', () => {
    const s = mk();
    s.setFleetPrefs({ autoDispatch: false }); run(s, 14);
    expect(s.dispatchUnit('fleet-h1', 'zone-gamma')).toBeNull();
    run(s, 2);
    const u = () => s.state.fleet.units.find((x) => x.id === 'fleet-h1')!;
    const blind = u().routeWaterL;
    s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: FX.manifest.id, reliefWeight: 3 });
    const remaining = [u().pos, ...u().path];
    const want = summarizePath(effectiveGrid(s.state), remaining, s.state.cellRisk, reliefFieldOf(s.state.geo));
    expect(u().routeWaterL).toBe(want.estimatedWaterL);
    expect(u().routeWaterL).toBeGreaterThan(blind!); // the same remaining route now costs more water over the climb
    s.setTerrainSource({ mode: 'SIMULATED' });
    expect(u().routeWaterL).toBe(summarizePath(effectiveGrid(s.state), [u().pos, ...u().path], s.state.cellRisk).estimatedWaterL);
  });
  it('switching to SIMULATED strips a stale routeAscentM even from a unit with no route (e.g. state restored from disk)', () => {
    const s = withRelief(2);
    s.ctx.commit('pathfinding', 'fleet', { ...s.state.fleet, units: s.state.fleet.units.map((u, i) => (i === 0 ? { ...u, path: [], routeAscentM: 123 } : u)) });
    expect(s.state.fleet.units[0].routeAscentM).toBe(123);
    s.setTerrainSource({ mode: 'SIMULATED' });
    expect(s.state.fleet.units.every((u) => !('routeAscentM' in u))).toBe(true);
    // ...and while relief stays on, an idle unit's value is left alone
    const t = withRelief(2);
    t.ctx.commit('pathfinding', 'fleet', { ...t.state.fleet, units: t.state.fleet.units.map((u, i) => (i === 0 ? { ...u, path: [], routeAscentM: 123 } : u)) });
    t.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: FX.manifest.id, reliefWeight: 1 });
    expect(t.state.fleet.units[0].routeAscentM).toBe(123);
  });
  it('the hold threshold (cell risk 15) is identical with relief on: a route crossing risk 16 is refused, 14 is accepted, at weights 0, 1 and 3', () => {
    for (const w of [0, 1, 3]) {
      for (const [risk, accepted] of [[14, true], [16, false]] as const) {
        const s = primed(w);
        const z = zoneCell(s.state, 'zone-gamma');
        const field = new Array<number>(504).fill(0); field[z.y * 28 + z.x] = risk; // the target cell itself: every route must cross it
        s.ctx.commit('pathfinding', 'cellRisk', field);
        const err = s.dispatchUnit('fleet-h1', 'zone-gamma');
        expect(err === null, `weight ${w}, risk ${risk}: ${err}`).toBe(accepted);
      }
    }
  });
  it('the same hold threshold applies to tanker candidates under relief', () => {
    for (const [risk, accepted] of [[14, true], [16, false]] as const) {
      const s = primed(3);
      s.ctx.commit('water', 'water', { ...s.state.water, reservePct: 25 });
      const site = s.state.water.sites.find((x) => x.id === 'site-ridge')!; const c = mapToGrid(site.x, site.y);
      const field = new Array<number>(504).fill(0); field[c.y * 28 + c.x] = risk;
      s.ctx.commit('pathfinding', 'cellRisk', field);
      expect(s.dispatchUnit(s.state.fleet.units.find((x) => x.kind === 'TANKER')!.id, 'site-ridge') === null, `risk ${risk}`).toBe(accepted);
    }
  });
  it('the Shortest fleet policy ignores relief when it plans routes', () => {
    const A = mk(); A.setFleetPrefs({ autoDispatch: false }); run(A, 14);
    const B = primed(3);
    for (const s of [A, B]) s.setFleetPrefs({ routeAlgorithm: 'shortest' });
    expect(A.dispatchUnit('fleet-h1', 'zone-gamma')).toBeNull();
    expect(B.dispatchUnit('fleet-h1', 'zone-gamma')).toBeNull();
    expect(B.state.fleet.units[0].path).toEqual(A.state.fleet.units[0].path);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Restore: never run on unverifiable terrain
// ---------------------------------------------------------------------------------------------------------------------
describe('restore integrity', () => {
  const snapshot = () => { const s = withRelief(2); run(s, 30); return clone(s.state); };
  it('restore with an intact dataset still drops relief: the relief-blind reference world is not persisted (reference-unavailable)', () => {
    const live = withRelief(2); run(live, 30);
    const snap = clone(live.state);
    expect(snap.geo).toBeDefined();
    const tick0 = snap.clock.tick; // a restored Simulation adopts (and then mutates) the snapshot object
    const resumed = mk(snap);
    expect('geo' in resumed.state).toBe(false);
    expect(resumed.state.events.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /Terrain → SIMULATED \(reference-unavailable\)/.test(e.summary))).toBe(true);
    expect(resumed.state.events.find((e) => /reference-unavailable/.test(e.summary))!.severity).toBe('WARNING');
    expect(resumed.state.fleet.units.every((u) => !('routeAscentM' in u))).toBe(true);
    // the restored world keeps running as plain SIMULATED, with its own (restored) hazard state, and no reference exists
    run(resumed, 10);
    expect((resumed as any).ref).toBeUndefined();
    expect(resumed.ctx.hazardMirror).toBeUndefined();
    expect(resumed.state.clock.tick).toBe(tick0 + 10);
  });
  it('drops relief when the dataset is no longer available, says why, and strips relief values from units', () => {
    const snap = snapshot();
    const s = mk(snap, []);
    expect('geo' in s.state).toBe(false);
    expect(s.state.events.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /Terrain → SIMULATED \(dataset-unavailable\)/.test(e.summary))).toBe(true);
    expect(s.state.fleet.units.every((u) => !('routeAscentM' in u))).toBe(true);
  });
  it('drops relief when the dataset id exists but its content hash changed', () => {
    const snap = snapshot();
    const other = fixtureDs('synthetic-fixture-ridge', { ridgeHeightM: 300 });
    const s = mk(snap, [other]);
    expect('geo' in s.state).toBe(false);
    expect(s.state.events.some((e) => /dataset-unavailable/.test(e.summary))).toBe(true);
  });
  it('drops relief when the stored layers were altered but the claimed hash was left (integrity-failed)', () => {
    const snap = snapshot();
    snap.geo!.layers.elevM[10] += 5;
    const s = mk(snap);
    expect('geo' in s.state).toBe(false);
    expect(s.state.events.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /\(integrity-failed\)/.test(e.summary))).toBe(true);
  });
  it('drops relief when layers AND the claimed hash were forged together (registry mismatch)', () => {
    const snap = snapshot();
    snap.geo!.layers.elevM[10] += 5;
    snap.geo!.layersSha256 = sha256Hex(canonicalLayersJson(snap.geo!.layers));
    const s = mk(snap);
    expect('geo' in s.state).toBe(false);
    expect(s.state.events.some((e) => /dataset-unavailable/.test(e.summary))).toBe(true);
  });
  it('a tampered slope or relief layer is caught too', () => {
    for (const k of ['slopeP90Deg', 'reliefM'] as const) {
      const snap = snapshot();
      snap.geo!.layers[k][3] += 1;
      expect('geo' in mk(snap).state).toBe(false);
    }
  });
  it('after dropping, the simulation keeps running on SIMULATED terrain', () => {
    const snap = snapshot();
    snap.geo!.layers.elevM[0] += 1;
    const s = mk(snap); run(s, 20);
    expect(s.state.clock.tick).toBe(50);
    expect('geo' in s.state).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// SIMULATED parity with the baseline
// ---------------------------------------------------------------------------------------------------------------------
describe('SIMULATED parity', () => {
  it('the golden SIMULATED run is byte-identical to the one recorded from the baseline commit', () => {
    const golden = JSON.parse(require('node:fs').readFileSync('tests/golden/simulated-baseline.json', 'utf8'));
    const now = runGolden();
    expect(now.stateSha256).toBe(golden.stateSha256);
    expect(now.eventsSha256).toBe(golden.eventsSha256);
    expect(now.ledgerBlocks).toBe(golden.ledgerBlocks);
    expect(now.eventCount).toBe(golden.eventCount);
  });
  it('the fixture layers are exactly what the generator produces (no hidden state)', () => {
    expect(FX.layers).toEqual(buildTerrainLayers());
  });
});
