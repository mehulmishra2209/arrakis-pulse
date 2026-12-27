#!/usr/bin/env python3
"""Mutation check for the relief-blind reference world (mirror-and-relay): inject one defect at a time, run the isolation,
terrain, hazard and engine tests, and require at least one failure. Sources are restored byte-for-byte after every mutant
(hash-checked). The unmutated suite must be green and its test count must not change. Run detached: nohup python3 ... &"""
import hashlib, json, os, shutil, subprocess, sys
SIM, HZ, MIR, FL = "shared/engine/simulation.ts", "shared/engine/engines/hazardEngine.ts", "shared/engine/hazardMirror.ts", "shared/engine/engines/fleetEngine.ts"
MUTANTS = [
 ("I1  main Hazard tick is not dormant while relief is on", [(HZ, "if (ctx.hazardMirror) return; // dormant", "if (false) return; // dormant")]),
 ("I2  main Hazard handlers still react to events", [(HZ, "if (!ctx.hazardMirror) fn(ev, ctx);", "fn(ev, ctx);")]),
 ("I3  main Hazard accepts manual zone locks", [(HZ, "if (ctx.hazardMirror) return false;", "if (false) return false;")]),
 ("I4  the hazard-mirror flag is never set", [(SIM, "    this.ctx.hazardMirror = true;\n  }", "  }")]),
 ("I5  the reference is given the terrain datasets", [(SIM, "      datasets: [...this.datasets.values()],\n", "      datasets: [...this.datasets.values()],\n      terrainDatasets: [...this.terrainDatasets.values()],\n")]),
 ("I6  a zone-lock command is not replayed on the reference", [(SIM, "run: (r) => r.setZoneLock(zoneId, locked, role)", "run: () => true")]),
 ("I7  a scenario change is not replayed on the reference", [(SIM, "run: (r) => r.setScenario(scenario, config, role)", "run: () => undefined")]),
 ("I8  the thumper command is not replayed on the reference", [(SIM, "run: (r) => r.setThumper(active, location, role)", "run: () => undefined")]),
 ("I9  a mirror pull is skipped for one stage", [(SIM, "          this.mirror!.pull(clockEv);", "          if (i !== 2) this.mirror!.pull(clockEv);")]),
 ("I10 relayed events are published twice", [(MIR, "      this.relayed.set(ev.seq, out);", "      this.host.bus.publish(ev.type, 'sandworm', structuredClone(ev.payload), { parent });\n      this.relayed.set(ev.seq, out);")]),
 ("I11 relayed events are dropped", [(MIR, "    for (const ev of batch) {", "    for (const ev of batch.slice(0, 0)) {")]),
 ("I12 mirrored slices are shared, not copied", [(MIR, "commit('sandworm', 'sandworm', structuredClone(r.sandworm))", "commit('sandworm', 'sandworm', r.sandworm)")]),
 ("I13 the hazard slice is not mirrored", [(MIR, "if (r.hazard !== this.lastHazard) {", "if (false) {")]),
 ("I14 the sandworm slice is not mirrored", [(MIR, "if (r.sandworm !== this.lastSandworm) {", "if (false) {")]),
 ("I15 relayed events lose their causal parent", [(MIR, "{ parent });\n      if (!out)", "{ parent: null });\n      if (!out)")]),
 ("I16 relayed payloads are altered", [(MIR, "this.host.bus.publish(ev.type, 'sandworm', structuredClone(ev.payload), { parent });\n      if (!out)", "this.host.bus.publish(ev.type, 'sandworm', { ...(structuredClone(ev.payload) as object), x: 1 } as never, { parent });\n      if (!out)")]),
 ("I17 restore keeps relief instead of dropping it", [(SIM, "    else reason = 'reference-unavailable';", "    else return;")]),
 ("I18 tick drift between worlds is not detected", [(SIM, "if (this.ref!.state.clock.tick !== this.state.clock.tick) throw", "if (false) throw")]),
 ("I19 the exactly-once check is disabled", [(MIR, "if (this.pending.length !== 0 || this.count !== published) {", "if (false) {")]),
 ("I20 a reference fault is ignored", [(MIR, "if (this.fault) throw", "if (false) throw")]),
 ("I21 a desync does not drop relief", [(SIM, "    this.discardReference();\n    const prev = this.state.geo;\n    if (!prev) return;", "    const prev = this.state.geo;\n    if (!prev) return;")]),
 ("I22 no catch-up hazard step after a mid-tick drop", [(SIM, "{ hazardTick(this.ctx); this.bus.drain(this.ctx); hazardDone = true; }", "{ hazardDone = true; }")]),
 ("I23 the unit-command policy is ignored", [(SIM, "spec.unitTargeted && this.referencePolicy === 'record'", "false")]),
 ("I24 skipped commands are not counted", [(SIM, "        this.bumpReference('skippedCommands');", "")]),
 ("I25 mirrored commands are not counted", [(SIM, "    } else this.bumpReference('mirroredCommands');", "    }")]),
 ("I26 a command main rejected is still replayed", [(SIM, "if (!this.ref || !spec.accepted()) return;", "if (!this.ref) return;")]),
 ("I27 enabling relief with a failing ledger is allowed", [(SIM, "this.state.audit.chainIntact === false", "false")]),
 ("I28 reset keeps the reference world", [(SIM, "    this.discardReference(); // a fresh state has no relief, so no reference world either\n", "")]),
 ("I29 turning relief off keeps the dormant flag", [(SIM, "    this.ref = undefined;\n    this.mirror = undefined;\n    delete this.ctx.hazardMirror;", "    this.ref = undefined;\n    this.mirror = undefined;")]),
 ("I31 the mirrored event baseline is ignored (inherited history)", [(MIR, "published - this.baseline;", "published;")]),
 ("I32 the reference runs its stage after main, not before", [(SIM, "      if (this.ref) attempt(() => this.ref!.runStage(i));\n      this.runStage(i);", "      this.runStage(i);\n      if (this.ref) attempt(() => this.ref!.runStage(i));")]),
]
OUT = '/tmp/mut-isolation-report.json'
TESTS = ["tests/hybrid-isolation.test.ts", "tests/hybrid-terrain.test.ts", "tests/hybrid-hazard.test.ts", "tests/engines.test.ts"]
sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()
def run_tests():
    if os.path.exists(OUT): os.remove(OUT)
    r = subprocess.run(["npx", "vitest", "run", *TESTS, "--reporter=json", f"--outputFile={OUT}"], capture_output=True, text=True, timeout=900)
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
    for p in files: shutil.copy(p, f"/tmp/mutiso-{os.path.basename(p)}.bak")
    try:
        for p, a, b in edits: srcs[p] = srcs[p].replace(a, b)
        for p in files: open(p, 'w').write(srcs[p])
        j = run_tests()
        if j.get('numTotalTests', 0) != BASE: print(f"!! {name}: {j.get('numTotalTests')} tests ran, expected {BASE}"); sys.exit(2)
        failed = [t['fullName'] for f in j.get('testResults', []) for t in f['assertionResults'] if t['status'] == 'failed']
    finally:
        for p in files: shutil.copy(f"/tmp/mutiso-{os.path.basename(p)}.bak", p)
    for p in files: assert sha(p) == before[p], f"restore failed for {p}"
    results.append((name, len(failed)))
    print(f"{'CAUGHT  ' if failed else 'SURVIVED'} {name}: {len(failed)} failing test(s)" + (f"  e.g. {failed[0][-100:]}" if failed else ""), flush=True)
surv = [n for n, c in results if c == 0]
print(f"\n{len(results)-len(surv)}/{len(results)} mutants caught; survivors: {surv or 'none'}")
sys.exit(1 if surv else 0)
