#!/usr/bin/env python3
"""Mutation check for the Pathfinding (terrain relief) integration: inject one defect at a time, run the terrain tests, and
require that at least one fails. Each mutant is a list of (file, old, new) edits applied together. Sources are restored
byte-for-byte after every mutant (checked with a hash). The unmutated suite must be green and its test count must not change."""
import hashlib, json, os, shutil, subprocess, sys

PF, FL, TR, SIM, TD, CTX = ("shared/engine/pathfinder.ts", "shared/engine/engines/fleetEngine.ts", "shared/engine/terrainRelief.ts",
                            "shared/engine/simulation.ts", "server/terrainDatasets.ts", "shared/engine/context.ts")
HAUL = "      const target = mapToGrid(z.x, z.y);\n      const res = findDesertPath(grid, s.fleet.depot.cell, target, opts, s.cellRisk, reliefOf(s));"
TANK = "      const target = mapToGrid(site.x, site.y);\n      const res = findDesertPath(grid, s.fleet.depot.cell, target, opts, s.cellRisk, reliefOf(s));"
MUTANTS = [
 ("M1  relief leaks into a path's cumulative worm risk", [(PF, "cumulativeWormRisk += (meta.wormRisk + extra) * stepLen;", "cumulativeWormRisk += (meta.wormRisk + extra) * stepLen * f;")]),
 ("M2  relief scales the worm-risk term of the edge cost", [(PF, "((meta.wormRisk + extra) / 5) * wormRiskWeight +", "((meta.wormRisk + extra) / 5) * wormRiskWeight * rf +")]),
 ("M3  downhill gets a discount (factor < 1, A* no longer admissible)", [(TR, "CLIMB_GAIN * Math.max(0, grade)", "CLIMB_GAIN * grade")]),
 ("M4  the Shortest baseline reads relief", [(PF, "const rf = relief && algorithm !== 'shortest' ?", "const rf = relief ?"), (PF, "? nb.stepLen * (meta.baseCost * 0.4 + 0.6)", "? nb.stepLen * (meta.baseCost * 0.4 + 0.6) * rf")]),
 ("M5  hauler dispatch candidates ignore relief", [(FL, HAUL, HAUL.replace("s.cellRisk, reliefOf(s))", "s.cellRisk)"))]),
 ("M6  tanker dispatch candidates ignore relief", [(FL, TANK, TANK.replace("s.cellRisk, reliefOf(s))", "s.cellRisk)"))]),
 ("M7  planRoute (solve, inbound, recall) ignores relief", [(FL, "...opts }, s.cellRisk, reliefOf(s));", "...opts }, s.cellRisk);")]),
 ("M8  in-flight route review ignores relief", [(FL, "const res = findDesertPath(grid, u.pos, dest, routeOptions(s.fleet), s.cellRisk, reliefOf(s));", "const res = findDesertPath(grid, u.pos, dest, routeOptions(s.fleet), s.cellRisk);")]),
 ("M9  a started route is summarised without relief (no ascent)", [(FL, "const sum = summarizePath(effectiveGrid(s), res.path, s.cellRisk, reliefOf(s));", "const sum = summarizePath(effectiveGrid(s), res.path, s.cellRisk);")]),
 ("M10 'Back to SIMULATED' leaves the geo key behind", [(SIM, "        delete this.state.geo;\n        this.bus.publish('TERRAIN_SOURCE_CHANGED', 'orchestrator', { mode: 'SIMULATED', datasetId: prev", "        this.bus.publish('TERRAIN_SOURCE_CHANGED', 'orchestrator', { mode: 'SIMULATED', datasetId: prev")]),
 ("M11 restore skips the layer-hash check", [(SIM, "else if (sha256Hex(canonicalLayersJson(geo.layers)) !== geo.layersSha256) reason", "else if (false) reason")]),
 ("M12 restore accepts a dataset whose registry hash differs", [(SIM, "if (!known || known.manifest.layersSha256 !== geo.layersSha256) reason", "if (!known) reason")]),
 ("M13 a synthetic fixture is labelled DERIVED", [(TR, "fixture ? 'SIMULATED' : 'DERIVED';", "'DERIVED';")]),
 ("M14 real elevation is labelled OBSERVED", [(TR, "fixture ? 'SIMULATED' : 'DERIVED';", "fixture ? 'SIMULATED' : 'OBSERVED';")]),
 ("M15 grade uses from-minus-to (uphill and downhill swapped)", [(TR, "(r.elevM[to] - r.elevM[from])", "(r.elevM[from] - r.elevM[to])")]),
 ("M16 slope read from the origin cell instead of the destination", [(TR, "r.slopeP90Deg[to] / SLOPE_REF_DEG", "r.slopeP90Deg[from] / SLOPE_REF_DEG")]),
 ("M17 relief weight is not clamped", [(SIM, "const weight = Math.min(RELIEF_WEIGHT_LIMITS[1], Math.max(RELIEF_WEIGHT_LIMITS[0], w));", "const weight = w;"), (TR, "round(clamp(reliefWeight, RELIEF_WEIGHT_LIMITS[0], RELIEF_WEIGHT_LIMITS[1]), 2)", "round(reliefWeight, 2)")]),
 ("M18 relief reclassifies the fictional terrain", [(SIM, "      this.ctx.commit('orchestrator', 'geo', computeGeo(ds, weight));", "      this.ctx.commit('orchestrator', 'geo', computeGeo(ds, weight));\n      this.state.terrain = this.state.terrain.map((row, y) => row.map((t, x) => (ds.layers.elevM[y * 28 + x] > 600 ? 'rock_outcrop' : t)));")]),
 ("M19 relief is added to the worm cell-risk field", [(FL, "return risk.map((v) => Math.round(v * 10) / 10);", "return risk.map((v, i) => Math.round((v + (s.geo ? s.geo.layers.slopeP90Deg[i] / 10 : 0)) * 10) / 10);")]),
 ("M20 the loader accepts any vertical datum", [(TD, "verticalDatum: z.literal('EGM2008'),", "verticalDatum: z.string(),")]),
 ("M21 the loader allows 50% missing data", [(TD, "export const MAX_NODATA_FRACTION = 0.05;", "export const MAX_NODATA_FRACTION = 0.5;")]),
 ("M22 distance uses a relief-inflated length", [(PF, "distanceKm += stepLen * CELL_KM;", "distanceKm += stepLen * CELL_KM * f;")]),
 ("M23 ascent and descent are swapped", [(PF, "if (dz > 0) ascentM += dz;\n      else descentM -= dz;", "if (dz > 0) descentM += dz;\n      else ascentM -= dz;")]),
 ("M24 slope cost constant drifts", [(TR, "export const SLOPE_COST_MAX = 0.6;", "export const SLOPE_COST_MAX = 0.7;")]),
 ("M25 the loader does not check the layer hash", [(TD, "!== m.layersSha256) throw new Error('layersSha256 mismatch", "!== m.layersSha256 && false) throw new Error('layersSha256 mismatch")]),
 ("M26 the loader skips the tile-coverage check", [(TD, "if (!m.tiles.some((t) => x >= t.bounds[0]", "if (false && !m.tiles.some((t) => x >= t.bounds[0]")]),
 ("M27 a source change leaves stale route water on in-flight units", [(FL, "return { ...rest, routeWaterL: sum.estimatedWaterL, ...(sum.ascentM", "return { ...rest, ...(sum.ascentM")]),
 ("M28 a source change leaves stale ascent on idle units", [(FL, "      changed = true;\n      return rest as FleetUnit;", "      return u;")]),
 ("M29 worm hold threshold is relaxed when relief is on", [(FL, "if (sum.maxCellRisk >= HOLD_RISK) continue;\n      const load = Math.min(u.capacityKg, available);", "if (sum.maxCellRisk >= HOLD_RISK * (s.geo ? 1.5 : 1)) continue;\n      const load = Math.min(u.capacityKg, available);")]),
 ("M30 the pathfinding engine may also write the geo slice", [(CTX, "pathfinding: ['terrain', 'cellRisk', 'stormCells', 'fleet'],", "pathfinding: ['terrain', 'cellRisk', 'stormCells', 'fleet', 'geo'],")]),
]
OUT = '/tmp/mut-terrain-report.json'
TESTS = ["tests/hybrid-terrain.test.ts", "tests/terrain-datasets.test.ts", "tests/terrain-pipeline.test.ts", "tests/terrain-api.test.ts", "tests/frontend.test.tsx"]
sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()
def run_tests():
    if os.path.exists(OUT): os.remove(OUT)
    r = subprocess.run(["npx", "vitest", "run", *TESTS, "--reporter=json", f"--outputFile={OUT}"], capture_output=True, text=True, timeout=600)
    if not os.path.exists(OUT): print(f"!! vitest wrote no report (exit {r.returncode})\n{r.stderr[-500:]}"); sys.exit(2)
    return json.load(open(OUT))
j = run_tests(); BASE = j['numTotalTests']
if j['numFailedTests'] != 0: print('!! the unmutated suite is not green; mutation results would be meaningless'); sys.exit(2)
print(f"unmutated suite: {BASE} tests, all passing", flush=True)
only = set(a for a in sys.argv[1:])
results = []
for name, edits in MUTANTS:
    if only and name.split()[0] not in only: continue
    files = sorted({p for p, _, _ in edits})
    srcs = {p: open(p).read() for p in files}
    for p, a, b in edits:
        if srcs[p].count(a) != 1: print(f"!! {name}: pattern not found exactly once in {p} ({srcs[p].count(a)})"); sys.exit(2)
    before = {p: sha(p) for p in files}
    for p in files: shutil.copy(p, f"/tmp/mut-{os.path.basename(p)}.bak")
    try:
        for p, a, b in edits: srcs[p] = srcs[p].replace(a, b)
        for p in files: open(p, 'w').write(srcs[p])
        j = run_tests()
        if j.get('numTotalTests', 0) != BASE: print(f"!! {name}: {j.get('numTotalTests')} tests ran, expected {BASE} (a mutant that breaks compilation must not count as 'caught')"); sys.exit(2)
        failed = [t['fullName'] for f in j.get('testResults', []) for t in f['assertionResults'] if t['status'] == 'failed']
    finally:
        for p in files: shutil.copy(f"/tmp/mut-{os.path.basename(p)}.bak", p)
    for p in files: assert sha(p) == before[p], f"restore failed for {p}"
    results.append((name, len(failed)))
    print(f"{'CAUGHT  ' if failed else 'SURVIVED'} {name}: {len(failed)} failing test(s)" + (f"  e.g. {failed[0][-110:]}" if failed else ""), flush=True)
surv = [n for n, c in results if c == 0]
print(f"\n{len(results)-len(surv)}/{len(results)} mutants caught; survivors: {surv or 'none'}")
sys.exit(1 if surv else 0)
