#!/usr/bin/env python3
"""Mutation check for the SPICE economy engine: inject one defect at a time, run the spice-related tests, and require at least one
failure. Sources are restored byte-for-byte after every mutant (hash-checked). The unmutated suite must be green and its test count
must not change. Run detached: nohup python3 scripts/mutation-spice.py > /tmp/mut-spice.log 2>&1 &"""
import hashlib, json, os, shutil, subprocess, sys
SP, UI = "shared/engine/engines/spiceEngine.ts", "src/modules/Spice.tsx"
MUTANTS = [
 ('S1  water throttle no longer limits output', [(SP, "const afterWater = afterStorm * throttle;", "const afterWater = afterStorm;")]),
 ('S2  hazard exposure no longer limits output', [(SP, "const afterHazard = afterWater * exposure;", "const afterHazard = afterWater;")]),
 ('S3  storm drag ignored', [(SP, "const afterStorm = zoneYield(open, active, stormDrag);", "const afterStorm = zoneYield(open, active, 0.04);")]),
 ('S4  a hazard-locked zone still produces', [(SP, "loss.lock = potential;\n      v = 0;", "loss.lock = potential;\n      v = potential;")]),
 ('S5  the field buffer cap is not enforced', [(SP, "Math.min(FIELD_BUFFER_CAP_KG, round1(p.zone.stockKg + gained))", "round1(p.zone.stockKg + gained)")]),
 ('S6  a full buffer does not halt extraction', [(SP, "z.stockKg >= FIELD_BUFFER_CAP_KG ? 0 :", "false ? 0 :")]),
 ('S7  BATCH_READY is never announced', [(SP, "if (before.stockKg < BATCH_READY_KG && stock >= BATCH_READY_KG)", "if (false)")]),
 ('S8  a pickup does not drain the field buffer', [(SP, "{ ...z, stockKg: round1(z.stockKg - kg) }", "{ ...z }")]),
 ('S9  a pickup can take more than the buffer holds', [(SP, "Math.min(ev.payload.requestKg, zone.stockKg)", "ev.payload.requestKg")]),
 ('S10 a delivery does not reach the depot reserve', [(SP, "ctx.commit('spice', 'spiceReserveKg', round1(s.spiceReserveKg + kg));", "")]),
 ('S11 delivered kilograms are not counted', [(SP, "deliveredKgTotal: round1(s.economy.deliveredKgTotal + kg),", "deliveredKgTotal: s.economy.deliveredKgTotal,")]),
 ('S12 the settlement hold is ignored (no escrow)', [(SP, "const held = s.economy.settlementHold;", "const held = false;")]),
 ('S13 escrow is not released when integrity is restored', [(SP, "revenueSolarisTotal: e.revenueSolarisTotal + e.escrowSolaris, escrowSolaris: 0", "revenueSolarisTotal: e.revenueSolarisTotal, escrowSolaris: 0")]),
 ('S14 a tamper alert does not start the settlement hold', [(SP, "{ ...ctx.state.economy, settlementHold: true }", "{ ...ctx.state.economy }")]),
 ('S15 autopilot has no minimum interval (thrashing)', [(SP, "s.clock.tick - ctx.state.lastRebalanceTick >= 8", "s.clock.tick - ctx.state.lastRebalanceTick >= 0")]),
 ('S16 autopilot rebalances for any gain', [(SP, "opt.yieldGainPct >= 6", "opt.yieldGainPct >= -100")]),
 ('S17 autopilot runs while switched off', [(SP, "if (ctx.state.autopilot && s.clock.tick", "if (s.clock.tick")]),
 ("S18 a hazard lock does not park the zone's crawlers", [(SP, "parkedBy: h.parkedBy ?? ('HAZARD_LOCK' as const)", "parkedBy: null")]),
 ('S19 releasing a lock does not unpark its crawlers', [(SP, "h.zoneId === zone.id && h.parkedBy === 'HAZARD_LOCK'", "false")]),
 ('S20 the market price ignores the depot reserve', [(SP, "(20000 - s.spiceReserveKg) / 20000", "0")]),
 ('S22 operator recall does not park the fleet', [(SP, "return h.parkedBy ? h : { ...h, state: 'IDLE' as const, vibrationDb: 6, parkedBy: 'OPERATOR' as const };", "return h;")]),
 ('S23 operator release leaves crawlers parked', [(SP, "return h.parkedBy === 'OPERATOR' ? { ...h, parkedBy: null, state: 'HARVESTING' as const } : h;", "return h;")]),
 ('S24 a rebalance can reassign crawlers in a locked zone', [(SP, "if (z.status === 'HAZARD_LOCK') return z;\n    const alloc", "if (false) return z;\n    const alloc")]),
 ('S25 a rebalance ignores crawlers held by locked zones', [(SP, "totalHarvesters: Math.max(0, cfg.totalHarvesters - lockedCrawlers),", "totalHarvesters: cfg.totalHarvesters,")]),
 ('S26 the rebalance risk ceiling is not clamped', [(SP, "clamp(custom?.maxRiskCeiling ?? s.optimizationConfig.maxRiskCeiling, 5, 200)", "(custom?.maxRiskCeiling ?? s.optimizationConfig.maxRiskCeiling)")]),
 ('S27 the forecast horizon is shortened', [(SP, "for (let h = 0; h <= 12; h++) {", "for (let h = 0; h <= 11; h++) {")]),
 ('S28 crawler duty ignores the water throttle', [(SP, "const duty = 0.6 + 0.4 * s.water.allocation.throttle;", "const duty = 1;")]),
 ('S29 water deliveries are booked as spice', [(SP, "if (ev.payload.cargo !== 'SPICE') return;", "")]),
 ('S30 extracted totals do not accumulate', [(SP, "extractedTotalKg: round1(p.zone.extractedTotalKg + gained)", "extractedTotalKg: p.zone.extractedTotalKg")]),
 ('S31 the fault limiter is not attributed', [(SP, "loss.fault = potential - afterFault;", "loss.fault = 0;")]),
 ('S32 the SIMULATED label is removed from revenue', [(UI, "sub=\"booked on physical delivery\" /> <ProvChip p=\"SIMULATED\" />", "sub=\"booked on physical delivery\" />")]),
 ('S33 the forecast is no longer labelled unvalidated', [(UI, "Unvalidated simulation forecast:", "Forecast:")]),
]
OUT = '/tmp/mut-spice-report.json'
TESTS = ["tests/spice-conservation.test.ts", "tests/spice-engine.test.ts", "tests/engines.test.ts", "tests/integration.test.ts", "tests/frontend.test.tsx", "tests/hybrid-isolation.test.ts"]
sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()
def run_tests():
    if os.path.exists(OUT): os.remove(OUT)
    r = subprocess.run(["npx", "vitest", "run", *TESTS, "--reporter=json", f"--outputFile={OUT}"], capture_output=True, text=True, timeout=1200)
    if not os.path.exists(OUT): print(f"!! vitest wrote no report (exit {r.returncode})\n{r.stderr[-500:]}"); sys.exit(2)
    return json.load(open(OUT))
j = run_tests(); BASE = j['numTotalTests']
if j['numFailedTests'] != 0: print('!! the unmutated suite is not green'); sys.exit(2)
print(f"unmutated suite: {BASE} tests, all passing", flush=True)
only = set(sys.argv[1:]); results = []
for name, edits in MUTANTS:
    if only and name.split()[0] not in only: continue
    files = sorted({p for p, _, _ in edits}); srcs = {p: open(p).read() for p in files}
    for p, a, b in edits:
        if srcs[p].count(a) != 1: print(f"!! {name}: pattern not found exactly once in {p} ({srcs[p].count(a)})"); sys.exit(2)
    before = {p: sha(p) for p in files}
    for p in files: shutil.copy(p, f"/tmp/mutspice-{os.path.basename(p)}.bak")
    try:
        for p, a, b in edits: srcs[p] = srcs[p].replace(a, b)
        for p in files: open(p, 'w').write(srcs[p])
        j = run_tests()
        if j.get('numTotalTests', 0) != BASE: print(f"!! {name}: {j.get('numTotalTests')} tests ran, expected {BASE}"); sys.exit(2)
        failed = [t['fullName'] for f in j.get('testResults', []) for t in f['assertionResults'] if t['status'] == 'failed']
    finally:
        for p in files: shutil.copy(f"/tmp/mutspice-{os.path.basename(p)}.bak", p)
    for p in files: assert sha(p) == before[p], f"restore failed for {p}"
    results.append((name, len(failed)))
    print(f"{'CAUGHT  ' if failed else 'SURVIVED'} {name}: {len(failed)} failing test(s)" + (f"  e.g. {failed[0][-100:]}" if failed else ""), flush=True)
surv = [n for n, c in results if c == 0]
print(f"\n{len(results)-len(surv)}/{len(results)} mutants caught; survivors: {surv or 'none'}")
sys.exit(1 if surv else 0)
