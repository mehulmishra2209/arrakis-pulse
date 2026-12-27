#!/usr/bin/env python3
"""Mutation check for the Hazard integration: inject one defect at a time, run the tests, and require that at least one fails.
Sources are restored byte-for-byte from a backup after every mutant (checked with a hash)."""
import hashlib, json, re, shutil, subprocess, sys

MUTANTS = [
 ("M1 real wind excites the worms", "shared/engine/sandwormModel.ts",
  "(16 + localVibration * stormGain * faultGain) * aggression * (thumperActive ? 0.72 : 1.0),",
  "(16 + localVibration * stormGain * faultGain) * aggression * (thumperActive ? 0.72 : 1.0) * (1 + (weather ? weather.windNoiseRms / 100 : 0)),"),
 ("M2 interference threshold drifts from the live-weather one", "shared/engine/environment.ts",
  "export const SENSOR_INTERFERENCE_GUST_KMH = 45;", "export const SENSOR_INTERFERENCE_GUST_KMH = 50;"),
 ("M3 hazard engine ignores the forcing", "shared/engine/engines/hazardEngine.ts",
  "    ...(s.environment ? { weather: s.environment.hazardForcing } : {}),\n", ""),
 ("M4 atmosphere key survives 'Back to SIMULATED'", "shared/engine/engines/hazardEngine.ts",
  "    if (prev) {\n      const { atmosphere: _gone, ...rest } = s.hazard;\n      void _gone;\n      ctx.commit('sandworm', 'hazard', rest);\n    }\n    return;",
  "    return;"),
 ("M5 a what-if value is still called DERIVED", "shared/engine/environment.ts",
  "provenance: fixture || perturbed ? 'SIMULATED' : 'DERIVED',", "provenance: fixture ? 'SIMULATED' : 'DERIVED',"),
 ("M6 reanalysis is called OBSERVED", "shared/engine/environment.ts",
  "const rawClass: Provenance = m.sourceKind === 'reanalysis' ? 'REANALYSIS' : 'OBSERVED';", "const rawClass: Provenance = 'OBSERVED';"),
 ("M7 dust ignores dry air", "shared/engine/environment.ts",
  "dustPotential: round(gustLoad * dryness, 3),", "dustPotential: round(gustLoad, 3),"),
 ("M8 hazard ignores 'dataset-unavailable'", "shared/engine/engines/hazardEngine.ts",
  "    if (ev.payload.reason === 'hourly') return;", "    if (ev.payload.reason !== 'mode-change') return;"),
 ("M9 SIMULATED mode gets a stray wind-noise term", "shared/engine/sandwormModel.ts",
  "(weather ? weather.windNoiseRms : 0)", "(weather ? weather.windNoiseRms : 0.01)"),
 ("M10 forecast timeline reads the weather (a fake forecast)", "shared/engine/sandwormModel.ts",
  "(scenario === 'coriolis_storm' ? 0.22 * offsetMin : 0);", "(scenario === 'coriolis_storm' ? 0.22 * offsetMin : 0) + (weather ? weather.windNoiseRms * offsetMin * 0.1 : 0);"),
 ("M11 wind what-if ignored in REPLAY safeguard removed", "shared/engine/simulation.ts",
  "        : { ...IDENTITY_PERTURBATION };", "        : { ...IDENTITY_PERTURBATION, ...(cfg.perturbation?.windScale ? { windScale: cfg.perturbation.windScale } : {}) };"),
 ("M12 interference on every sensor", "shared/engine/sandwormModel.ts",
  "weather?.sensorInterference) && sIdx % 3 === 0", "weather?.sensorInterference) && sIdx % 1 === 0"),
]
OUT = '/tmp/mut-report.json'
TESTS = ["tests/hybrid-hazard.test.ts", "tests/hybrid-water.test.ts", "tests/environment.test.ts"]
sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()
results = []
import os
if os.path.exists(OUT): os.remove(OUT)
_r = subprocess.run(["npx", "vitest", "run", *TESTS, "--reporter=json", f"--outputFile={OUT}"], capture_output=True, text=True, timeout=400)
_j = json.load(open(OUT))
BASE = _j['numTotalTests']
if _j['numFailedTests'] != 0: print('!! the unmutated suite is not green, mutation results would be meaningless'); sys.exit(2)
print(f"unmutated suite: {BASE} tests, all passing")
for name, path, a, b in MUTANTS:
    src = open(path).read()
    if src.count(a) != 1:
        print(f"!! {name}: pattern found {src.count(a)} times, expected exactly 1"); sys.exit(2)
    before = sha(path); shutil.copy(path, '/tmp/mut.bak')
    open(path, 'w').write(src.replace(a, b))
    try:
        import os
        if os.path.exists(OUT): os.remove(OUT)
        r = subprocess.run(["npx", "vitest", "run", *TESTS, "--reporter=json", f"--outputFile={OUT}"], capture_output=True, text=True, timeout=400)
        # Never treat 'no report' as 'no failures': that would silently make every mutant look survivable or caught.
        if not os.path.exists(OUT): print(f"!! {name}: vitest wrote no report (exit {r.returncode})\n{r.stderr[-500:]}"); sys.exit(2)
        j = json.load(open(OUT))
        if j.get('numTotalTests', 0) != BASE: print(f"!! {name}: {j.get('numTotalTests')} tests ran, expected {BASE}"); sys.exit(2)
        failed = [t['fullName'] for f in j.get('testResults', []) for t in f['assertionResults'] if t['status'] == 'failed']
    finally:
        shutil.copy('/tmp/mut.bak', path)
    assert sha(path) == before, f"restore failed for {path}"
    results.append((name, len(failed), failed[:2]))
    print(f"{'CAUGHT ' if failed else 'SURVIVED'} {name}: {len(failed)} failing test(s)" + (f"  e.g. {failed[0][:110]}" if failed else ""), flush=True)
surv = [n for n, c, _ in results if c == 0]
print(f"\n{len(results)-len(surv)}/{len(results)} mutants caught; survivors: {surv or 'none'}")
sys.exit(1 if surv else 0)
