# Traceability matrix

Source of requirements: the master instruction for this project (sections 2 to 13), the later hybrid-data programme (real ERA5 / Copernicus DEM
pathways, SIMULATED by default) and the phase briefs (Spice, Security, final integration). Status values:

* **Implemented**: built, and exercised by a test or runtime check that was actually run (evidence named).
* **Partial**: built, but with a stated gap in scope or in evidence.
* **Missing**: not built.
* **Planned**: deliberately deferred, with the reason.

Test file names refer to `tests/`; scripts to `scripts/`; browser suites to `e2e/`. Counts are in `docs/FIVE_ENGINE_INTEGRATION_REPORT.md`.

## A. Architecture (master instruction sections 3 and 4)

| ID | Requirement | Status | Code | Evidence | Notes |
|---|---|---|---|---|---|
| A1 | One authoritative `SimulationState` | Implemented | `shared/engine/simulation.ts`, `types.ts` | `integration.test` (determinism, persistence round trip); `check:integration` | server pushes the state over SSE; the browser holds no second simulation |
| A2 | Typed events, validated payloads | Implemented | `events.ts` (`EVENT_SCHEMAS`) | `integration.test` (bus rejects malformed); `verify:engines` | 44 event types |
| A3 | Predictable ordering, no circular loops | Implemented | `events.ts` (FIFO, depth cap, loop guard) | `integration.test`; `cross-engine.test` section 2 (causal forest, no loop drops over a six-scenario run) | |
| A4 | Controlled state mutation (engines write only their slices) | Implemented | `context.ts` (`OWNERSHIP`, `commit`) | `cross-engine.test` section 1 (each stage alone touches only its own slices); `integration.test`; mutation G1 | |
| A5 | Centralised clock, reset, speed | Implemented | `simulation.ts` | `integration.test` TEST F; `api.test`; `cross-engine.test` section 5 (reset leaves no residue) | |
| A6 | Each engine independently verifiable | Implemented | engines under `shared/engine/engines/` | `cross-engine.test` section 1; `engines.test` (pure models); `verify:engines` | the engines are independent in state ownership; they are not independent processes |
| A7 | All five engines publish and consume cross-engine events | Implemented | all engines | `cross-engine.test` section 2 (14 observed engine-to-engine edges); mutation W1 to W17 | edge map in the integration report |
| A8 | Reference-world isolation (relief never reaches hazard) | Implemented | `hazardMirror.ts`, `simulation.ts` | `hybrid-isolation.test`; `cross-engine.test` section 6; `mutation:isolation` | doubles tick cost with relief on (measured, report) |

## B. Engine connections (master instruction section 3)

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| B1 | Water availability constrains Spice | Implemented | `integration.test` TEST A; mutation W-water edges; `check:spice` |
| B2 | Sandworm threat affects extraction (HAZARD_LOCK) | Implemented | TEST B; `cross-engine.test` section 3 (locked zone never harvests, checked every tick); `check:integration` |
| B3 | Threat zones affect pathfinding; fleet reacts | Implemented | TEST B and C; `cross-engine.test` (no hauler en route to a locked zone, every tick) |
| B4 | Pathfinding decides feasible transport (water and spice destinations) | Implemented | `fleetEngine.ts`; `integration.test` hold/resume/abort lifecycle |
| B5 | Security records spice trades, water allocation, hazard, route decisions | Implemented | `securityEngine.ts`; `cross-engine.test` section 7 (every non-seed block cites a real event; delivery traced block, settlement event, fleet delivery) | the ledger records operations and trades; it does not record every event (CLOCK_TICK etc.) |
| B6 | Critical events reach the dashboard alerts | Implemented | `dashboardEngine.ts`; TEST E; `check:integration` | `HAZARD_ZONE_EXPOSURE_CHANGED` (CRITICAL) is not itself an alert; the lock it leads to is (see limitation 6) |
| B7 | Security freezes spice hauling and escrows revenue on tamper; the water tanker is exempt | Implemented | `integration.test` Phase-1 connections; `cross-engine.test` section 3 and 5; mutations G2 to G4 | |
| B8 | Resource optimisation influences water distribution | Partial | `SPICE_REBALANCED` consumed by water | `cross-engine.test` edge spice to water | influence is demand-side only (crawler count changes cooling demand); no explicit water-optimiser feedback loop |

## C. Security (master instruction sections 2 and 3; security phase)

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| C1 | No signing secret in the client | Implemented | `check:secrets` (bundle scan); `api.test` secret leaks |
| C2 | Authentication and role authorisation (viewer, operator, admin) | Implemented | `api.test`; `security-api.test` (every mutating route, 401/403); `check:security`; `check:integration` |
| C3 | Validation of every mutating route | Implemented | `security-api.test` (table covers exactly the routes the app registers) |
| C4 | CORS restricted | Implemented | `api.test`; `check:headers` |
| C5 | Ledger tamper detection (hash chain, HMAC, anchor) | Implemented | `engines.test`; `security-ledger.test` (duplicate, reorder, delete); mutations L1 to L4 |
| C6 | Signed, rollback-aware persistence | Partial | `server/persistence.ts`; `security-persistence.test`; `check:security` | defeats replacing the state file alone; does not defeat restoring the whole data directory (pinned by a test) |
| C7 | Replay protection | **Missing** | none | demonstrated absent by test and runtime check; documented, not claimed |
| C8 | Non-repudiation / per-user identity | **Missing** | none | HMAC is symmetric; identity is the role only |
| C9 | TLS | **Planned** | none | must be terminated in front of the server (`docs/SECURITY_INTEGRATION.md`) |
| C10 | Rejected-request visibility | Implemented | `securityMonitor.ts`; `security-api.test`; frontend test |
| C11 | Admin-only reset and red-team controls | Implemented | `app.ts`; `security-api.test`; `check:integration`; e2e |

## D. Data pathways (hybrid programme)

| ID | Requirement | Status | Code | Evidence |
|---|---|---|---|---|
| D1 | SIMULATED is the default and byte-identical to the frozen baseline | Implemented | everything dataset-related is opt-in and additive | `npm run golden` (`7f35bdf3…adf3c`, `876a246d…6481`); `hybrid-*` tests; `cross-engine.test` section 6 |
| D2 | Water uses a stored environment dataset (ERA5 REANALYSIS) when selected | Implemented (pathway) | `environment.ts`, `waterEngine.ts` | `hybrid-water.test`, `environment*.test` (synthetic fixture and a test double only) |
| D3 | Hazard uses dataset wind (interference) | Implemented (pathway) | `hazardEngine.ts` | `hybrid-hazard.test`, `check:hazard` (fixture only) |
| D4 | Pathfinding uses derived relief (Copernicus GLO-30, DERIVED) | Implemented (pathway) | `terrainRelief.ts`, `fleetEngine.ts` | `hybrid-terrain.test`, `terrain-*.test`, `check:terrain` (fixture and test double only) |
| D5 | Real ERA5 data fetched and verified | **Planned** (official CDS tooling implemented: `scripts/cds/fetch_era5_cds.py`, `scripts/build-era5-cds.ts`, `scripts/lib/era5Cds.ts`, `h5netcdf` backend; offline tests `era5-cds.test`, `selftest_extract.py`) | `scripts/fetch-datasets.ts` | `data:verify` prints "No dataset files yet"; the sandbox has no network route to the data hosts. **Run locally** |
| D6 | Real Copernicus DEM fetched and verified | **Planned** (ranged read implemented: `--ranged`, `terrain-ranged.test`) | `scripts/fetch-terrain.ts` | `terrain:verify` prints PENDING. **Run locally** |
| D7 | Fixtures and test doubles can never be mistaken for real data | Implemented | provenance classes, `SYNTHETIC TEST FIXTURE` labels | `cross-engine.test` section 6 (no OBSERVED/REANALYSIS/DERIVED under a fixture; fictional machinery stays SIMULATED); frontend tests |
| D8 | Predictions labelled and unvalidated | Implemented | PREDICTED chips; forecast disclaimer | frontend test; mutation S33; no accuracy claim exists anywhere |

## E. Interface and operations (sections 5 to 9, 11)

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| E1 | Grand Command overview from live state | Implemented | TEST E (dashboard numbers derived from state); e2e |
| E2 | Five engine modules with cross-engine data | Implemented | `src/modules/*`; e2e `workflows` |
| E3 | Cinematic desert / mountain / galaxy environments | Implemented | `src/environments`; `e2e:cinematic` (contrast and shots) |
| E4 | No dead controls | Implemented | e2e `workflows`, `map-security`, `live`, `hybrid`, `terrain` (every module's controls exercised) |
| E5 | Start, pause, resume, step, speed, reset, scenario, fleet, route, ack, verify | Implemented | `api.test`; e2e |
| E6 | Desktop and laptop layouts | Implemented | e2e at 1400 and 1600 wide |
| E7 | Tablet layout | **Partial** | e2e at 960×540 and phone widths (360, 390, 412); no run at 768 to 1024 portrait |
| E8 | No console errors in the browser | Implemented | e2e asserts none (except labelled deliberate probes) |
| E9 | Performance | Implemented | `e2e:perf` (median frame 16.7 ms in all scene and effect modes); isolation overhead measured (`measure:isolation`) |
| E10 | Accessibility | Partial | contrast checks in `e2e:cinematic`; ARIA roles on alerts; no screen-reader run, no full WCAG audit |

## F. Verification and operations (section 10, 13)

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| F1 | Each engine tested individually | Implemented | `engines.test`; `cross-engine.test` section 1; `spice-*.test`; `hybrid-*.test` |
| F2 | TEST A to F scenarios | Implemented | `integration.test` |
| F3 | Cross-engine consistency, failure and recovery | Implemented | `cross-engine.test` sections 3 to 5; `check:integration` |
| F4 | Tests are able to fail (mutation testing) | Implemented | `mutation:security` 42/42, `mutation:spice` 32/32, `mutation:isolation`, `mutation:integration` 21/21 (re-run clean in the final pass) |
| F5 | Build, type-check | Implemented | `npm run verify` |
| F6 | **Lint** | **Missing** | no linter is configured in this repository; the type-checker (strict) is the only static gate |
| F7 | Production serving and persistence | Implemented | `npm start`; `check:*` scripts start the real server |
| F8 | Dependency audit | Implemented | `npm audit --omit=dev`: 0 vulnerabilities at the time of the run |
| F9 | Frontend/backend state divergence removed | Implemented | `src/api/client.ts` ("NO local fallback"); `check:sse` |

## G. Earlier audit findings (master instruction section 2)

| Finding | Status |
|---|---|
| Engines mostly isolated | Fixed (A7, B1 to B7) |
| No central event bus | Fixed (A2, A3) |
| Browser and server states could diverge; silent fallback | Fixed (F9) |
| Signing secret exposed to browser | Fixed (C1) |
| APIs lacked authentication and validation; CORS permissive | Fixed (C2 to C4) |
| Pathfinding static | Fixed (TEST C; hazard and terrain reroute) |
| Speed control broken; fleet reset and storm config defects | Fixed (TEST F, `integration.test`) |
| Water forecast misleading | Addressed (PREDICTED label, persistence forecast stated as such); accuracy not validated |
| Persistence and production serving missing | Fixed (C6 partial, F7) |
| Cross-engine and frontend/backend tests insufficient | Addressed (F1 to F4) |
