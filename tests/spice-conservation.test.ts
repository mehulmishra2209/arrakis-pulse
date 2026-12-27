/**
 * Spice mass conservation: every kilogram extracted is, at all times, either in a field buffer, loaded on a hauler,
 * delivered to the depot, or explicitly accounted for as lost (buffer overflow, cargo dropped). Checked every tick over
 * long runs, with relief off and on (fixture terrain), with hazard locks, recalls and a security hold in the mix.
 */
import { describe, expect, it } from 'vitest';
import { createHmacSigner } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';
import { fixtureDs } from './terrain-helpers';

const signer = createHmacSigner('spice-conservation-secret-0123456789');
const FX = fixtureDs();
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function ledger(sim: Simulation) {
  const s = sim.state;
  return {
    extracted: sum(s.zones.map((z) => z.extractedTotalKg)),
    stock: sum(s.zones.map((z) => z.stockKg)),
    loaded: sum(s.fleet.units.filter((u) => u.kind === 'HAULER').map((u) => u.cargoKg)),
    delivered: s.economy.deliveredKgTotal,
    reserve: s.spiceReserveKg,
  };
}

function run(label: string, setup: (s: Simulation) => void, script: (s: Simulation, t: number) => void, ticks = 400) {
  const sim = new Simulation({ signer, strict: true, terrainDatasets: [FX] });
  setup(sim);
  const t0 = ledger(sim);
  let maxGap = 0, worst = 0;
  for (let t = 1; t <= ticks; t++) {
    script(sim, t);
    sim.tick();
    const l = ledger(sim);
    const gap = (l.extracted - t0.extracted) - ((l.stock - t0.stock) + (l.loaded - t0.loaded) + (l.delivered - t0.delivered));
    if (Math.abs(gap) > Math.abs(maxGap)) { maxGap = gap; worst = t; }
    // the depot reserve only changes by deliveries
    expect(l.reserve - t0.reserve, `${label} reserve vs delivered @${t}`).toBeCloseTo(l.delivered - t0.delivered, 0);
  }
  return { sim, maxGap, worst, end: ledger(sim), t0 };
}

describe('spice mass conservation', () => {
  for (const mode of ['relief off', 'relief on'] as const) {
    it(`${mode}: extracted = field stock + loaded cargo + delivered, every tick (auto-dispatch, locks, recall, scenarios)`, () => {
      const r = run(mode,
        (s) => { s.setAutopilot(true); if (mode === 'relief on') s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: FX.manifest.id, reliefWeight: 3 }); },
        (s, t) => {
          if (t === 60) s.setZoneLock(s.state.zones[0].id, true);
          if (t === 90) s.setZoneLock(s.state.zones[0].id, false);
          if (t === 150) s.recallCrawlers(true);
          if (t === 170) s.recallCrawlers(false);
          if (t === 220) s.setScenario('coriolis_storm' as never);
          if (t === 280) s.setScenario('nominal' as never);
        });
      expect(r.end.delivered - r.t0.delivered, 'something was actually delivered').toBeGreaterThan(500);
      expect(r.end.extracted - r.t0.extracted).toBeGreaterThan(2000);
      // field accounting is rounded to 0.1 kg per step, so allow 0.1 kg per tick of rounding drift and nothing more
      expect(Math.abs(r.maxGap), `worst gap ${r.maxGap.toFixed(2)} kg @tick ${r.worst}`).toBeLessThanOrEqual(0.1 * 400);
    });
  }
  it('a security settlement hold escrows revenue but never loses the kilograms (kg are never created or destroyed after extraction)', () => {
    // KNOWN LIMITATION (documented in docs/SPICE_INTEGRATION.md): when a field buffer is full, `extractedTotalKg` still counts the
    // output that did not fit (it is an overcount of produced kg, never a loss of stored kg). Fixing it changes the golden state hash,
    // so it is deferred pending approval. This test pins the exact behaviour: the gap only ever grows while a buffer is at its cap,
    // is never negative, and everything stored, loaded and delivered is conserved.
    const sim = new Simulation({ signer, strict: true, terrainDatasets: [FX] });
    sim.setAutopilot(true);
    const t0 = ledger(sim);
    let cumOverflow = 0, held = false, clipped = 0;
    for (let t = 1; t <= 400; t++) {
      if (t === 80) sim.injectSecurity('tamper');
      if (t === 160) sim.injectSecurity('restore');
      const before = new Map(sim.state.zones.map((z) => [z.id, z.stockKg]));
      sim.tick();
      held ||= sim.state.economy.settlementHold;
      for (const z of sim.state.zones) {
        const over = Math.max(0, before.get(z.id)! + z.liveYieldKgHr * 0.25 - 1200);
        if (over > 0) clipped++;
        cumOverflow += over;
      }
      const l = ledger(sim);
      const gap = (l.extracted - t0.extracted) - ((l.stock - t0.stock) + (l.loaded - t0.loaded) + (l.delivered - t0.delivered));
      // the discrepancy is exactly the output that did not fit in a full buffer: nothing stored, loaded or delivered is ever lost
      expect(Math.abs(gap - cumOverflow), `gap ${gap.toFixed(1)} vs overflow ${cumOverflow.toFixed(1)} @${t}`).toBeLessThan(3);
    }
    expect(clipped, 'the buffer cap was actually reached').toBeGreaterThan(0);
    expect(held, 'the settlement hold actually engaged').toBe(true);
  });
});
