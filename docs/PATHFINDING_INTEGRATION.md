# Pathfinding engine: real-terrain integration (Phase 3, third engine)

Status: implemented and verified against the **synthetic terrain fixture and a test double only**. **No real elevation file has been fetched or verified.** The build sandbox cannot reach the Copernicus/AWS hosts, so real-data verification is **pending** until you run `npm run terrain:fetch` on a machine with internet access (see "Getting real terrain").

## What real terrain does, and what it never does
A stored, validated elevation window can make **steep or rough ground cost more to cross**. That is all.

| Real input (per 2.5 km cell) | Effect in the Pathfinding engine |
|---|---|
| Mean elevation (m) | Uphill grade between two cells raises the *movement and water* cost of that step. Downhill has **no discount**. |
| 90th-percentile local slope (deg) | Rougher destination cell raises the same costs (saturates at 30 deg). |
| Relief, P95 minus P5 (m) | Shown on the map and in the cell read-out only. It is not used in any cost. |

Cost factor per edge (modelling assumption, not vehicle physics), with relief weight `w` (0 to 3, default 1):

`f = (1 + w * 0.6 * min(1, slopeP90[to] / 30)) * (1 + w * min(1, 4 * max(0, grade)))`, `grade = (elev[to] - elev[from]) / (step length * 2500 m)`.

`f >= 1` always, so the A* heuristic stays admissible (tested against Dijkstra). It multiplies `baseCost` and the water term only.

**Never affected by real terrain, by code path:** worm risk (`cellRisk`, `computeCellRisk`), the hold thresholds, the fictional terrain classes (firm sand, dunes, drum sand, worm sign...), storm cells, zones, water sites, the distance of a route (planar, 2.5 km per cell, no slant length), and the "Shortest" baseline policy (relief-blind). Tests, mutation checks and a runtime check enforce each of these.

### Isolation of the hazard field: the relief-blind reference world
**The finding.** A direct path from relief into worms or `cellRisk` never existed, but an *indirect* one did. With relief on, the fleet drives different routes, and Hazard reads the fleet three ways: `fleetNoise()` (moving vehicles are seismic noise sources), harvester states (non-IDLE harvesters are acoustic sources, and their state follows zone stock drained by fleet pickups), and event-triggered sensor refreshes (`FLEET_DISPATCHED`, `SPICE_ZONE_STATUS_CHANGED`, `WATER_SCARCITY_CONSTRAINT`, `SPICE_REBALANCED`, `SCENARIO_CHANGED`, `ENVIRONMENT_UPDATED`). In a probe (fixture, weight 3, auto-dispatch) `sandworm` diverged at tick 3, `cellRisk` at tick 7 and `hazard` at tick 13. Neutralising only `fleetNoise` was not enough: `sandworm` still diverged at tick 84 through the harvester channel, so routing inputs alone cannot isolate it.

**The fix (mirror-and-relay).** While relief is on, the main world's Hazard engine is dormant (`ctx.hazardMirror`). A second `Simulation` (the *reference world*) is cloned from the exact current state when relief is enabled. It has no `geo`, no terrain datasets and no relief input, so its fleet routes never see relief. It runs in lockstep, stage by stage (hazard, water, spice, fleet, security): reference stage *i*, then main stage *i*, then the mirror copies the reference's `sandworm` and `hazard` slices into the main state and relays the reference's hazard events into the main bus exactly once, in order, with identical payloads and main-world sequence numbers. Operator commands the main world accepted are replayed on the reference in the same order before the main bus drains. The reference is never persisted, never writes the event log, the ledger, SSE or any external system: only its hazard slices and hazard events cross over.

**What is guaranteed.** At the end of every tick, `sandworm`, `hazard`, `cellRisk` and the exposure bands equal those of a standalone SIMULATED simulation fed the same accepted commands. Relief still changes fleet route costs, dispatch decisions, vehicle movement and water use in the main world. This is tested tick by tick (`tests/hybrid-isolation.test.ts`) for relief from startup, mid-run enable, mid-run disable and re-enable, scenario changes, thumper, zone locks, water and fleet commands, auto-dispatch and fleet returns.

**What is not guaranteed (read this).**
- *Within a tick*, the two worlds differ at stage boundaries: for example the main world's fleet stage sees the hazard field of the same tick, but a reaction by the main world's own fleet to relayed hazard events occurs after the relay. Only end-of-tick equality is promised.
- **Sensors hear the SIMULATED reference world's vehicles and harvesters** while relief is active, not the relief-routed ones. Sensor readings, worm tracking and `cellRisk` therefore describe a world in which relief does not exist. This is deliberate and is shown in the provenance table and in the Pathfinding panel.
- Human-in-the-loop reactions (an operator reacting to a relief-routed vehicle) are outside the guarantee.
- If relief is switched on after an earlier relief episode, the reference starts from the exact current state, which may already carry earlier influence on the fleet and zones. Switching relief **off** leaves the hazard state exactly as the reference produced it, then Hazard resumes live on the main world's own fleet.
- Relayed events carry main-world sequence numbers and causal chains (parent = the relayed parent, else the tick's `CLOCK_TICK` or the command's `OPERATOR_ACTION`). Alert ids and the event log therefore differ from a standalone run even though the hazard payloads are equal. Ledger block counts and `telemetryHistory` differ by design when the terrain switch itself is an operator action.
- Enabling relief is refused while the ledger fails verification (`audit.chainIntact === false`), because the reference constructor re-audits the cloned state.

**Rejected commands (decision you may flip).** A command is replayed on the reference only if the main world accepted it. Non-unit commands must be accepted identically by the reference, otherwise relief is **disabled explicitly** (`TERRAIN_SOURCE_CHANGED`, reason `reference-desync`); the reference history is never allowed to diverge silently. Unit-targeted commands (`commandUnit`, `dispatchUnit`) are different: the two worlds' fleets legitimately differ, so a unit may exist in one state and not in the other. With the default `referencePolicy: 'record'` such a command is skipped on the reference, a `REFERENCE_COMMAND_SKIPPED` warning event is published and `geo.reference.skippedCommands` is incremented; relief stays on. With `referencePolicy: 'disable'` it drops relief with `reference-desync` instead.

**Failure behaviour.** Any exception, a tick mismatch, a missing or duplicated hazard event, or an exception inside a reference handler drops relief with reason `reference-desync` (a visible `TERRAIN_SOURCE_CHANGED` WARNING). If the failure happens before the tick's hazard step was mirrored, the main world runs that hazard step live as a catch-up so no tick of hazard is skipped. Stale reference state is never used, and relief-influenced Hazard calculations are never silently substituted. A restart restores no reference world: a persisted state that still carries `geo` is restored as SIMULATED with reason `reference-unavailable`; the operator re-enables relief explicitly.

**Cost (measured, fixture, 600 ticks, median of 5 runs, `scripts/measure-isolation-overhead.ts`).** Tick time p50 1.01 ms to 2.48 ms (p99 4.28 to 7.36 ms); CPU 899 to 1929 ms per 600 ticks (+115 %); wall +122 %; heap +1.4 MB. This includes the relief pathfinding cost itself, not only the reference world. SIMULATED runs pay nothing: no reference is created, the tick sequence is unchanged and the golden hashes are byte-identical to the baseline.

## Provenance
| Item | Real dataset | Fixture |
|---|---|---|
| Elevation, slope, relief layers | **DERIVED** (block statistics of a satellite surface model) | SIMULATED |
| Route costs, water estimate, ascent along a route | SIMULATED | SIMULATED |
| Fleet movement and dispatch decisions | SIMULATED | SIMULATED |
| Terrain classes, worm risk, hold thresholds | SIMULATED | SIMULATED |

A fixture is never labelled DERIVED or OBSERVED. A dataset is never labelled OBSERVED or REANALYSIS (those classes stay for weather). The UI shows `REAL TERRAIN · SATELLITE` or `SYNTHETIC FIXTURE · NOT REAL TERRAIN`, with a symbol and a word, never colour alone.

## Source and licence
- **Primary:** Copernicus DEM GLO-30, a digital **surface** model (dunes and vegetation included), 30 m, heights in metres above the **EGM2008** geoid (EPSG:3855), WGS84 horizontal (EPSG:4326), Cloud-Optimised GeoTIFF tiles on the public `copernicus-dem-30m` AWS bucket.
- **Cross-check only:** SRTM 1 arc-second (`.hgt`, EGM96). Compared and reported by `--cross-check-dir`; never merged, never substituted.
- Skipped this phase: ESA WorldCover.
- **Licence and attribution wording are written from documentation and memory. Please re-check the Copernicus DEM licence terms and attribution text before publishing.** The tile-naming pattern and the availability of every tile for this window are **unverified**.

## Resolution mismatch (30 m source, 2.5 km grid)
The map is 28 x 18 cells of 2.5 km (70 x 45 km) centred on 21.0 N, 51.0 E (the Rub' al Khali weather site). It straddles four tiles (N20/N21 x E050/E051). Each cell summarises about 83 x 83 = 6,889 source pixels, so it keeps **mean height, P90 slope and height range** and not individual dune faces. Slopes are Horn slopes at 30 m, then the P90 of the cell, so roughness survives averaging. A surface model includes dunes, which move; this is terrain context for a simulation, not a trafficability survey.

## Integrity and safety
- Files are validated at server start (strict schema, ranges, finite values only, layer sha256, CRS, vertical datum, units, window size within 3 % of 70 x 45 km, every cell centre inside a listed tile, unique tile names, nodata at most 5 %, no cell without a valid sample). Rejected files are listed in the UI with the reason and never loaded.
- Fixtures load only with `ARRAKIS_ALLOW_FIXTURES=true`, must be titled `SYNTHETIC TEST FIXTURE`, and must not list tiles. Real files and fixtures must live in separate directories. **A fixture is never substituted for real data**: a missing or rejected real file means SIMULATED terrain.
- A restored run keeps its layers inline but is re-checked: unknown dataset or a different registry hash drops to SIMULATED (`dataset-unavailable`); layers that no longer hash to their claimed value drop to SIMULATED (`integrity-failed`). Both publish `TERRAIN_SOURCE_CHANGED` and strip relief values from units. A restored state that still carries `geo` is always dropped with `reference-unavailable`, because the reference world is not persisted; re-enable relief explicitly.
- `POST /api/terrain-source` needs an operator token, uses a strict schema, clamps the weight, rejects unknown datasets before any ledger action. `GET` is viewer. Terrain and weather sources are independent (no 409 coupling). Nothing in the browser bundle reads GeoTIFFs: `geotiff` is a **dev dependency** used only by `scripts/fetch-terrain.ts`, and `check:secrets` fails the build if it or tile-format strings appear in `dist`.

## Fleet behaviour and caveats
- Relief is used by every route search: the API solve, hauler and tanker dispatch candidates, auto-dispatch, recall/abort routing, and the in-flight route review. All five call sites are covered by tests against an independent oracle.
- **In-flight caveat:** a unit that is already moving adopts a new route only when the review finds a lower worm-risk route (existing rule). Switching terrain source therefore re-evaluates routes, but a moving unit may keep its old path. New dispatches always use relief.
- `routeWaterL` and `routeAscentM` on a unit are **display-only**: on a source change they are recomputed for the *remaining* route (`[position, ...path]`) under the new source; `routeAscentM` is removed when relief is off. They never feed a decision.
- `routeAscentM` exists only while relief is on; the SIMULATED state has no `geo`, `routeAscentM`, `ascentM` or `descentM` key at all.

## Getting real terrain
```
npm run terrain:fetch -- --plan      # print the window, tiles and URLs (no network)
npm run terrain:fetch                # download the tiles (cached in .cache/terrain/), summarise, validate, write datasets/terrain/<id>.json
npm run terrain:fetch -- --cross-check-dir /path/to/srtm   # optional SRTM comparison, report only
npm run terrain:verify               # re-validate stored files; prints PENDING when there are none
```
Then restart the server and choose **Environment, Real terrain** in the top bar. Retrieval date, tile hashes and quality figures are recorded by the script and shown in the UI, never typed by hand. `ARRAKIS_TERRAIN_DIR` (default `datasets/terrain`) sets the directory.

## Assumptions (modelling choices, not measurements)
Slope reference 30 deg, slope cost +60 %, climb gain 4x grade capped at +100 %, weight 0 to 3. They are constants in `shared/engine/terrainRelief.ts`. There is no vehicle physics (traction, fuel, thermal), and no attempt to calibrate against real crawler data.

## Verification
Unit, integration, API, frontend, runtime, browser and mutation evidence are listed in the final report: `npm run verify`, `npm run check:terrain`, `node e2e/run.mjs`, `npm run mutation:pathfinding`, `python3 scripts/mutation-isolation.py` (relief isolation, 31 mutants).
