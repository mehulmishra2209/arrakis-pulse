/**
 * Fingerprint of the default SIMULATED mode: a fixed, scripted run covering all five engines.
 * Prints sha256 digests of the final state and of the full event stream so any change to
 * simulated behaviour (even one rounded digit) is detected.
 *
 *   tsx scripts/golden-simulated.ts            # print the fingerprint
 *
 * tests/golden/simulated-baseline.json holds the fingerprint produced by the *frozen baseline*
 * code (commit c8989eb, SHA-256 ae2cd2ca...), so the hybrid build can be compared against it.
 */
import { createHmacSigner, sha256Hex } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';

export interface Fingerprint { ticks: number; stateSha256: string; eventsSha256: string; ledgerBlocks: number; eventCount: number; reservePct: number; spiceReserveKg: number }

export function runGolden(ticks = 300): Fingerprint {
  const sim = new Simulation({ signer: createHmacSigner('golden-secret-0123456789abcdef'), strict: true });
  const events: string[] = [];
  let lastSeq = 0;
  // Every event record, every tick: seq, tick, type, source, consumers, causal parent, depth, severity and the summary text (which carries the numbers).
  const keep = () => { for (const r of sim.bus.records) if (r.seq > lastSeq) { events[r.seq] = `${r.seq}|${r.tick}|${r.type}|${r.source}|${r.consumedBy.join(',')}|${r.causedBy}|${r.depth}|${r.severity}|${r.summary}`; lastSeq = Math.max(lastSeq, r.seq); } };
  for (let t = 1; t <= ticks; t++) {
    if (t === 20) sim.setWaterOverride('CONSERVE');
    if (t === 40) sim.setWaterOverride(null);
    if (t === 60) sim.setScenario('drought');
    if (t === 120) sim.setScenario('worm_incursion');
    if (t === 170) sim.setScenario('coriolis_storm');
    if (t === 220) sim.setScenario('nominal');
    if (t === 230) sim.setWaterPolicy({ rationLevelPct: 85, stillsuitReclaimPct: 90, vaporatorBoostPct: 110, coolingRecyclePct: 80 });
    if (t === 250) sim.injectSecurity('tamper');
    if (t === 270) sim.injectSecurity('restore');
    sim.tick();
    keep();
  }
  const s = sim.state;
  return {
    ticks,
    stateSha256: sha256Hex(JSON.stringify(s)),
    eventsSha256: sha256Hex(events.filter(Boolean).join('\n')),
    ledgerBlocks: s.transactions.length,
    eventCount: events.filter(Boolean).length,
    reservePct: s.water.reservePct,
    spiceReserveKg: s.spiceReserveKg,
  };
}

if (process.argv[1]?.endsWith('golden-simulated.ts')) console.log(JSON.stringify(runGolden(), null, 2));
