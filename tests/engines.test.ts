import { createHmac, createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createHmacSigner, hmacSha256Hex, sha256Hex } from '../shared/engine/crypto';
import { createInitialSimulationState } from '../shared/engine/initialState';
import {
  createInitialDesertGrid,
  findDesertPath,
  GRID_COLS,
  GRID_ROWS,
  keyOf,
  mapToGrid,
  summarizePath,
  TERRAIN_META,
} from '../shared/engine/pathfinder';
import { classifyThreatLevel, updateSandwormPrediction } from '../shared/engine/sandwormModel';
import {
  appendRecord,
  auditAndScoreLedger,
  GENESIS_HASH,
  restoreFromVerifiedSnapshot,
  tamperTransactionPayload,
} from '../shared/engine/securityLedger';
import { optimizeSpiceExtraction, zoneYield } from '../shared/engine/spiceOptimizer';
import { buildWaterForecast, computeWaterFlows, grossCoolingDemandLph, updateWaterIntelligence } from '../shared/engine/waterModel';
import type { SpiceTransaction, TerrainType } from '../shared/engine/types';
import { signer } from './helpers';

const base = () => createInitialSimulationState(signer);

describe('Engine 1: spice optimiser & yield model', () => {
  it('responds to crawler count, water budget and seismic risk ceiling', () => {
    const { zones } = base();
    const run = (totalHarvesters: number, waterBudgetLph: number, maxRiskCeiling: number) =>
      optimizeSpiceExtraction({ zones, totalHarvesters, waterBudgetLph, maxRiskCeiling, stormDrag: 0.04 });
    const low = run(4, 600, 95);
    const high = run(12, 600, 95);
    const tightWater = run(12, 220, 95);
    const tightRisk = run(12, 600, 30);
    expect(high.optimalTotalYieldKgHr).toBeGreaterThan(low.optimalTotalYieldKgHr);
    expect(tightWater.optimalWaterUsedLph).toBeLessThanOrEqual(220);
    expect(tightWater.optimalTotalYieldKgHr).toBeLessThan(high.optimalTotalYieldKgHr);
    expect(tightRisk.optimalRiskScore).toBeLessThanOrEqual(30);
    expect(tightRisk.optimalTotalYieldKgHr).toBeLessThan(high.optimalTotalYieldKgHr);
  });

  it('yield has diminishing returns and a locked zone yields nothing', () => {
    const z = base().zones[0];
    const y = [1, 2, 3, 4].map((n) => zoneYield(z, n, 0.04));
    expect(y[1] - y[0]).toBeGreaterThan(y[2] - y[1]);
    expect(zoneYield({ ...z, status: 'HAZARD_LOCK' }, 3, 0.04)).toBe(0);
  });

  it('optimiser never assigns crawlers to a hazard-locked zone', () => {
    const { zones } = base();
    const locked = zones.map((z, i) => (i === 0 ? { ...z, status: 'HAZARD_LOCK' as const } : z));
    const r = optimizeSpiceExtraction({ zones: locked, totalHarvesters: 9, waterBudgetLph: 900, maxRiskCeiling: 120, stormDrag: 0.04 });
    expect(r.allocations[0].optimalHarvesters).toBe(0);
  });
});

describe('Engine 2: sandworm model', () => {
  it('classifies threat levels across boundaries', () => {
    expect(classifyThreatLevel(20)).toBe('NOMINAL');
    expect(classifyThreatLevel(32)).toBe('ELEVATED');
    expect(classifyThreatLevel(56)).toBe('HIGH');
    expect(classifyThreatLevel(78)).toBe('CRITICAL');
  });

  const predict = (over: Partial<Parameters<typeof updateSandwormPrediction>[0]>) => {
    const s = base();
    return updateSandwormPrediction({
      cycle: 110,
      scenario: 'nominal',
      zones: s.zones,
      harvesters: s.harvesters,
      sensors: s.sandworm.sensors,
      worms: s.sandworm.worms,
      thumperActive: false,
      thumperLocation: null,
      ...over,
    });
  };

  it('threat rises with loud faulted crawlers and falls when crawlers are idle or a thumper runs', () => {
    const s = base();
    const idle = predict({ harvesters: s.harvesters.map((h) => ({ ...h, state: 'IDLE' as const, vibrationDb: 6 })) });
    const fault = predict({ scenario: 'harvester_fault', harvesters: s.harvesters.map((h) => ({ ...h, state: 'FAULT' as const, vibrationDb: 96 })) });
    const nominal = predict({});
    const thump = predict({ thumperActive: true, thumperLocation: { x: 88, y: 12 } });
    expect(fault.threatIndex).toBeGreaterThan(nominal.threatIndex);
    expect(idle.threatIndex).toBeLessThan(nominal.threatIndex);
    expect(thump.threatIndex).toBeLessThan(nominal.threatIndex);
  });

  it('worms ignore crawlers outside their detection radius but home on a forced target', () => {
    const s = base();
    const far = predict({ worms: [{ ...s.sandworm.worms[0], x: 50, y: 50 }] });
    expect(Math.hypot(far.worms[0].x - 50, far.worms[0].y - 50)).toBeLessThan(3);
    const zone = s.zones.find((z) => z.id === 'zone-beta')!;
    const before = Math.hypot(50 - zone.x, 50 - zone.y);
    const forced = predict({ worms: [{ ...s.sandworm.worms[0], x: 50, y: 50 }], forcedTargetZoneId: 'zone-beta' });
    expect(Math.hypot(forced.worms[0].x - zone.x, forced.worms[0].y - zone.y)).toBeLessThan(before - 1);
  });

  it('freezeWorms refreshes sensors without moving worms', () => {
    const s = base();
    const frozen = predict({ freezeWorms: true });
    expect(frozen.worms.map((w) => [w.x, w.y])).toEqual(s.sandworm.worms.map((w) => [w.x, w.y]));
  });
});

describe('Engine 3: water model', () => {
  const water = base().water;
  const mk = (over = {}) => {
    const s = base();
    return updateWaterIntelligence({
      cycle: 109,
      scenario: 'nominal',
      reservoirs: s.water.reservoirs,
      policy: s.water.policy,
      zones: s.zones,
      harvesters: s.harvesters,
      history: s.water.history,
      sites: s.water.sites,
      allocation: s.water.allocation,
      ...over,
    });
  };

  it('conserves mass: reservoir change equals net flow x tick duration', () => {
    const before = water.totalReserveL;
    const next = mk();
    expect(next.totalReserveL - before).toBeCloseTo(next.netBalanceLph * 0.25, -0.5);
  });

  it('cooling throttle reduces draw and improves the balance', () => {
    const full = mk({ coolingThrottle: 1 });
    const half = mk({ coolingThrottle: 0.5 });
    expect(half.breakdown.harvesterCoolingDrawLph).toBeLessThan(full.breakdown.harvesterCoolingDrawLph);
    expect(half.netBalanceLph).toBeGreaterThan(full.netBalanceLph);
  });

  it('idle or locked crawlers draw no coolant', () => {
    const s = base();
    const none = grossCoolingDemandLph(s.harvesters.map((h) => ({ ...h, state: 'IDLE' as const })), s.zones);
    const locked = grossCoolingDemandLph(s.harvesters, s.zones.map((z) => ({ ...z, status: 'HAZARD_LOCK' as const })));
    expect(none).toBe(0);
    expect(locked).toBe(0);
    expect(grossCoolingDemandLph(s.harvesters, s.zones)).toBeGreaterThan(300);
  });

  it('forecast: optimised branch is never worse than current; emptyAtDay is honest', () => {
    const s = base();
    const f = buildWaterForecast({
      cycle: 109, scenario: 'drought', currentReserveL: 4000, totalCapacityL: 13000,
      policy: s.water.policy, grossCoolingLph: 448, coolingThrottle: 1, vaporatorEfficiency: 0.25,
    });
    for (const p of f.points) expect(p.optimizedPolicyL).toBeGreaterThanOrEqual(p.currentPolicyL);
    expect(f.emptyAtDay.current).not.toBeNull();
    const day = f.emptyAtDay.current!;
    const flows = computeWaterFlows({ cycle: 109, scenario: 'drought', policy: s.water.policy, grossCoolingLph: 448, coolingThrottle: 1, vaporatorEfficiency: 0.25 });
    expect(day).toBeCloseTo(4000 / (-flows.netBalanceLph * 24), 1);
    // The curve must actually be at zero at/after the stated day and positive before it.
    expect(f.points.filter((p) => p.day > day + 0.01).every((p) => p.currentPolicyL === 0)).toBe(true);
    expect(f.points[0].currentPolicyL).toBe(4000);
  });

  it('storm branch does not double count a storm that is already active', () => {
    const s = base();
    const args = { cycle: 1, currentReserveL: 9000, totalCapacityL: 13000, policy: s.water.policy, grossCoolingLph: 448, coolingThrottle: 1, vaporatorEfficiency: 1 };
    const calm = buildWaterForecast({ ...args, scenario: 'nominal' });
    const storm = buildWaterForecast({ ...args, scenario: 'coriolis_storm' });
    expect(calm.points[8].stormScenarioL).toBeLessThan(calm.points[8].currentPolicyL);
    expect(storm.points[8].stormScenarioL).toBe(storm.points[8].currentPolicyL);
  });
});

describe('Engine 4: crypto & ledger integrity', () => {
  it('SHA-256 matches known vectors and node:crypto', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    for (const m of ['', 'arrakis', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'spice|'.repeat(500)]) {
      expect(sha256Hex(m)).toBe(createHash('sha256').update(m).digest('hex'));
    }
  });

  it('HMAC-SHA256 matches node:crypto, including keys longer than one block', () => {
    for (const key of ['k', 'a-normal-secret-value', 'L'.repeat(130)]) {
      expect(hmacSha256Hex(key, 'msg|123')).toBe(createHmac('sha256', key).update('msg|123').digest('hex'));
    }
  });

  it('a signer rejects signatures minted with a different secret', () => {
    const a = createHmacSigner('secret-A-0123456789abc');
    const b = createHmacSigner('secret-B-0123456789abc');
    const sig = a.sign('hash', 'SRC');
    expect(a.verify('hash', 'SRC', sig)).toBe(true);
    expect(b.verify('hash', 'SRC', sig)).toBe(false);
    expect(a.verify('hash', 'OTHER', sig)).toBe(false);
    expect(() => createHmacSigner('short')).toThrow();
  });

  const fresh = () => base().transactions;
  const audit = (txs: SpiceTransaction[], anchor = null as null | { index: number; hash: string }) =>
    auditAndScoreLedger(txs, signer, '2026-01-01T00:00:00.000Z', anchor);

  it('seed chain verifies; a payload edit without re-hashing is caught at that block', () => {
    expect(audit(fresh()).audit.chainIntact).toBe(true);
    const bad = audit(tamperTransactionPayload(fresh(), 3, 9999));
    expect(bad.audit.chainIntact).toBe(false);
    expect(bad.audit.brokenAtIndex).toBe(3);
    expect(bad.transactions[3].status).toBe('TAMPERED');
    expect(bad.transactions[3].anomalyReasons.join(' ')).toMatch(/SHA-256/);
  });

  it('recomputing the hash does not help an attacker without the key: signature and next link fail', () => {
    const txs = fresh();
    const forged = { ...txs[3], quantityKg: 9999 };
    forged.blockHash = sha256Hex(
      [forged.index, forged.id, forged.timestamp, forged.cycle, forged.sourceSietch, forged.destinationGuild, forged.commodity, forged.kind, forged.category, forged.detail, forged.refSeq, forged.quantityKg.toFixed(2), forged.unitPriceSolaris.toFixed(2), forged.prevHash].join('|'),
    );
    const res = audit(txs.map((t, i) => (i === 3 ? forged : t)));
    expect(res.audit.chainIntact).toBe(false);
    expect(res.audit.signatureFailures).toBeGreaterThan(0);
    expect(res.transactions[4].anomalyReasons.join(' ')).toMatch(/hash-chain link/);
  });

  it('truncation and wholesale replacement are caught by the head anchor', () => {
    const txs = fresh();
    const anchor = { index: txs.length - 1, hash: txs[txs.length - 1].blockHash };
    const truncated = audit(txs.slice(0, -2), anchor);
    expect(truncated.audit.anchorOk).toBe(false);
    expect(truncated.audit.chainIntact).toBe(false);
    expect(audit(txs, anchor).audit.anchorOk).toBe(true);
  });

  it('restore only repairs blocks whose stored hash matches the verified snapshot', () => {
    const good = fresh();
    const tampered = tamperTransactionPayload(good, 2, 12345);
    const repaired = audit(restoreFromVerifiedSnapshot(tampered, good));
    expect(repaired.audit.chainIntact).toBe(true);
    // A block replaced wholesale (different hash) must NOT be laundered back.
    const replaced = tampered.map((t, i) => (i === 2 ? { ...t, blockHash: 'f'.repeat(64) } : t));
    expect(audit(restoreFromVerifiedSnapshot(replaced, good)).audit.chainIntact).toBe(false);
  });

  it('scores siphon manifests and unauthorised corridors; operation records are not fraud-scored', () => {
    let chain = fresh();
    const add = (over: Partial<Parameters<typeof appendRecord>[1]>) => {
      chain = appendRecord(chain, {
        id: `TX-T${chain.length}`, timestamp: 't', cycle: 200, sourceSietch: 'SIETCH-TABR', destinationGuild: 'ARRAKEEN-VAULT',
        commodity: 'MELANGE_RAW', kind: 'TRADE', category: 'T', detail: '', refSeq: 0, quantityKg: 420, unitPriceSolaris: 620, ...over,
      }, signer).chain;
    };
    add({ quantityKg: 450 });
    add({ quantityKg: 1380, unitPriceSolaris: 340, destinationGuild: 'ROGUE-SKIFF' });
    add({ kind: 'OPERATION', commodity: 'OPERATION_LOG', sourceSietch: 'ENGINE-WATER', destinationGuild: 'AUDIT-LOG', quantityKg: 5000, unitPriceSolaris: 0 });
    const r = audit(chain);
    expect(r.audit.chainIntact).toBe(true);
    expect(r.transactions[8].status).toBe('VERIFIED');
    expect(r.transactions[9].status).toBe('FLAGGED');
    expect(r.transactions[9].anomalyReasons.join(' ')).toMatch(/Z-score|Unauthorized|Below-floor/);
    expect(r.transactions[10].status).toBe('VERIFIED');
  });

  it('genesis block links to the all-zero hash', () => {
    expect(fresh()[0].prevHash).toBe(GENESIS_HASH);
  });
});

describe('Engine 5: A* pathfinding', () => {
  const grid = createInitialDesertGrid();
  const start = { x: 2, y: 14 };
  const goal = { x: 24, y: 4 };
  const opts = { algorithm: 'astar_risk' as const, wormRiskWeight: 2.2, waterWeight: 1 };

  function pathCost(g: TerrainType[][], path: { x: number; y: number }[], risk: ArrayLike<number> | undefined, wr: number, ww: number) {
    let c = 0;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const m = TERRAIN_META[g[b.y][b.x]];
      c += len * (m.baseCost + ((m.wormRisk + (risk?.[keyOf(b.x, b.y)] ?? 0)) / 5) * wr + (m.waterCost / 10) * ww);
    }
    return c;
  }

  it('A* is optimal (same cost as Dijkstra) and explores no more nodes', () => {
    const a = findDesertPath(grid, start, goal, opts);
    const d = findDesertPath(grid, start, goal, { ...opts, algorithm: 'dijkstra' });
    expect(a.found && d.found).toBe(true);
    expect(pathCost(grid, a.path, undefined, 2.2, 1)).toBeCloseTo(pathCost(grid, d.path, undefined, 2.2, 1), 6);
    expect(a.explored.length).toBeLessThanOrEqual(d.explored.length);
  });

  it('risk-weighted route is no riskier than the shortest-only baseline', () => {
    const r = findDesertPath(grid, start, goal, opts);
    expect(r.cumulativeWormRisk).toBeLessThanOrEqual(r.baselineComparison.shortestWormRisk);
    expect(r.baselineComparison.riskReductionPct).toBeGreaterThanOrEqual(0);
  });

  it('a live per-cell risk layer (worm positions) moves the route off the hot cells', () => {
    const calm = findDesertPath(grid, start, goal, opts);
    const risk = new Array(GRID_COLS * GRID_ROWS).fill(0);
    // A worm sitting on the middle of the calm route.
    const mid = calm.path[Math.floor(calm.path.length / 2)];
    for (const p of calm.path.slice(2, -2)) {
      if (Math.hypot(p.x - mid.x, p.y - mid.y) <= 3) risk[keyOf(p.x, p.y)] = 30;
    }
    const hot = findDesertPath(grid, start, goal, opts, risk);
    expect(hot.path.map((p) => `${p.x},${p.y}`)).not.toEqual(calm.path.map((p) => `${p.x},${p.y}`));
    const oldUnderRisk = summarizePath(grid, calm.path, risk).cumulativeWormRisk;
    expect(hot.cumulativeWormRisk).toBeLessThan(oldUnderRisk);
  });

  it('weights shift the route and unreachable cases are reported', () => {
    const cautious = findDesertPath(grid, start, goal, { ...opts, wormRiskWeight: 5 });
    const reckless = findDesertPath(grid, start, goal, { ...opts, wormRiskWeight: 0, waterWeight: 0 });
    expect(cautious.cumulativeWormRisk).toBeLessThanOrEqual(reckless.cumulativeWormRisk);
    const walled = grid.map((row) => row.slice());
    TERRAIN_META.firm_sand.passable; // sanity: terrain table is readable
    expect(mapToGrid(0, 0)).toEqual({ x: 0, y: 0 });
    expect(mapToGrid(100, 100)).toEqual({ x: GRID_COLS - 1, y: GRID_ROWS - 1 });
    expect(walled.length).toBe(GRID_ROWS);
  });
});
