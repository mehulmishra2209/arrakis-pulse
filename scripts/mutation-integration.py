#!/usr/bin/env python3
"""Mutation check for the FIVE-ENGINE integration: disconnect one cross-engine wire (turn a subscription handler into a no-op) or break
one shared guard at a time, run the integration-related tests, and require at least one failure. Sources are restored byte-for-byte
(hash-checked). The unmutated suite must be green and its test count must not change.
Run detached: nohup python3 scripts/mutation-integration.py > /tmp/mut-integration.log 2>&1 &"""
import hashlib, json, os, re, shutil, subprocess, sys
E = "shared/engine/engines/"
SP, WA, FL, SE, HZ = E + "spiceEngine.ts", E + "waterEngine.ts", E + "fleetEngine.ts", E + "securityEngine.ts", E + "hazardEngine.ts"
def wire(path, ev, eng):
    """Edit that turns the subscription of `eng` to `ev` into a no-op (the wire is cut)."""
    txt = open(path).read()
    m = re.search(r"bus\.subscribe\('%s', '%s', \(([^)]*)\) => \{" % (ev, eng), txt)
    if not m: print(f"!! wire not found: {ev} {eng} in {path}"); sys.exit(2)
    return (path, m.group(0), m.group(0) + " return;")
WIRES = [
 (SP, 'HAZARD_LOCK_ENGAGED', 'spice'), (SP, 'HAZARD_LOCK_RELEASED', 'spice'), (SP, 'FLEET_ARRIVED_AT_ZONE', 'spice'), (SP, 'FLEET_DELIVERED', 'spice'),
 (SP, 'SECURITY_TAMPER_DETECTED', 'spice'), (SP, 'SECURITY_INTEGRITY_RESTORED', 'spice'),
 (WA, 'FLEET_ARRIVED_AT_SITE', 'water'), (WA, 'FLEET_DELIVERED', 'water'), (WA, 'ENVIRONMENT_UPDATED', 'water'),
 (FL, 'HAZARD_FIELD_UPDATED', 'pathfinding'), (FL, 'HAZARD_LOCK_ENGAGED', 'pathfinding'), (FL, 'SCENARIO_CHANGED', 'pathfinding'), (FL, 'TERRAIN_SOURCE_CHANGED', 'pathfinding'),
 (FL, 'SPICE_CARGO_LOADED', 'pathfinding'), (FL, 'WATER_CARGO_LOADED', 'pathfinding'), (FL, 'SECURITY_TAMPER_DETECTED', 'pathfinding'), (FL, 'SECURITY_INTEGRITY_RESTORED', 'pathfinding'),
]
MUTANTS = [(f"W{i+1:<2} wire cut: {ev} -> {eng}", [wire(p, ev, eng)]) for i, (p, ev, eng) in enumerate(WIRES)]
MUTANTS += [
 ('G1  engine ownership is not enforced', [("shared/engine/context.ts", "if (!OWNERSHIP[engine].includes(key)) {", "if (false) {")]),
 ('G2  the security freeze does not stop haulers', [(FL, "if (s.fleet.suspendedBySecurity && u.kind === 'HAULER') continue;", "")]),
 ('G3  a frozen hauler can still be dispatched by hand', [(FL, "if (u.kind === 'HAULER' && s.fleet.suspendedBySecurity) return 'Spice hauling is frozen: the ledger failed verification';", "")]),
 ('G4  the freeze is never lifted', [(FL, "ctx.commit('pathfinding', 'fleet', { ...ctx.state.fleet, suspendedBySecurity: false });", "")]),
]
OUT = '/tmp/mut-integration-report.json'
TESTS = ["tests/cross-engine.test.ts", "tests/integration.test.ts", "tests/hybrid-water.test.ts", "tests/hybrid-hazard.test.ts"]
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
    for p in files: shutil.copy(p, f"/tmp/mutint-{os.path.basename(p)}.bak")
    try:
        for p, a, b in edits: srcs[p] = srcs[p].replace(a, b)
        for p in files: open(p, 'w').write(srcs[p])
        j = run_tests()
        if j.get('numTotalTests', 0) != BASE: print(f"!! {name}: {j.get('numTotalTests')} tests ran, expected {BASE}"); sys.exit(2)
        failed = [t['fullName'] for f in j.get('testResults', []) for t in f['assertionResults'] if t['status'] == 'failed']
    finally:
        for p in files: shutil.copy(f"/tmp/mutint-{os.path.basename(p)}.bak", p)
    for p in files: assert sha(p) == before[p], f"restore failed for {p}"
    results.append((name, len(failed)))
    print(f"{'CAUGHT  ' if failed else 'SURVIVED'} {name}: {len(failed)} failing test(s)" + (f"  e.g. {failed[0][-100:]}" if failed else ""), flush=True)
surv = [n for n, c in results if c == 0]
print(f"\n{len(results)-len(surv)}/{len(results)} mutants caught; survivors: {surv or 'none'}")
sys.exit(1 if surv else 0)
