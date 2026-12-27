# ARRAKIS PULSE — Five-Engine Functionality & Integration Audit

Verification-only. No engine, algorithm, UI, auth or performance code was changed for this audit. The only
additions are `scripts/audit-trace.ts` (read-only tracer, `npm run audit:trace`) and this report; raw trace
output is in `docs/ENGINE_TRACE.txt`.

Evidence was produced by running things, not by reading code alone:

| Evidence | Result |
|---|---|
| `npx vitest run` | 6 files, **138/138** tests passed |
| `npm run verify:engines` | **32/32** checks passed (isolation, bus, influence matrix, API/SSE) |
| Live API probe (real server, 38 requests) | all behaved as designed after correcting 4 wrong expectations of mine (see Phase 2) |
| `npm run audit:trace` (strict-mode sim, real scenarios) | measured cause→effect chains below |
| `npx tsc --noEmit` | clean |

Not done here: no new browser/E2E run for this audit (the auth E2E from the previous task covered the UI path).

---

## Phase 1 — The five engines

Dashboard modules are **not** the engines. The simulation has 5 computational engines on a typed event bus,
plus 2 supporting components that are not engines.

| # | Engine (id) | Responsibility | Core files | Algorithms |
|---|---|---|---|---|
| 1 | **Spice** (`spice`) | Yield, crawler allocation, economy, forecast | `engines/spiceEngine.ts`, `spiceOptimizer.ts` | Diminishing-returns yield with plume-saturation; allocation optimiser; limiter attribution (water/hazard/storm/transport/lock/fault); revenue with escrow |
| 2 | **Sandworm / Hazard** (`sandworm`) | Predictive threat and zone exposure | `engines/hazardEngine.ts`, `sandwormModel.ts` | Worm movement and agitation, per-cell risk field, breach probability, threat index, zone exposure bands, lock/release with hysteresis |
| 3 | **Water** (`water`) | Reserve, demand, allocation | `engines/waterEngine.ts`, `waterModel.ts` | Reserve balance, allocation curve (NORMAL/CONSERVE/EMERGENCY), cooling throttle, days-remaining projection, operator override |
| 4 | **Pathfinding / Fleet** (`pathfinding`) | Routing, dispatch, mission lifecycle | `engines/fleetEngine.ts`, `pathfinder.ts` | A\* with worm-risk and water weights, Dijkstra and shortest baselines, in-flight replanning, hold/resume/abort/damage |
| 5 | **Security** (`security`) | Integrity, fraud scoring, tamper response | `engines/securityEngine.ts`, `securityLedger.ts`, `crypto.ts` | SHA-256 hash chain, HMAC-SHA256 signatures (server-only key), head anchor, incremental audit + full audit every 40 ticks, anomaly scoring |

Not engines: **Orchestrator** (`simulation.ts`: clock, scenarios, operator commands, bus drain) and the
**Dashboard aggregator** (`engines/dashboardEngine.ts`: alerts, metrics, telemetry history; subscribes to every event
type, emits none). The UI modules (Overview/Grand Command, Spice, Sandworm, Water, Pathfinding, Security) only render
`SimulationState` and issue commands through the API.

**State management.** One `SimulationState`. Each engine writes only its own slices via `ctx.commit(engine, key, value)`,
which throws on a violation (`OWNERSHIP` in `context.ts`):

| Engine | Owned state |
|---|---|
| spice | zones, harvesters, optimization*, economy, yieldForecast, spiceReserveKg, spiceYieldKgHr, autopilot, lastRebalanceTick |
| sandworm | sandworm, hazard |
| water | water |
| pathfinding | terrain, cellRisk, stormCells, fleet |
| security | transactions, ledgerTotal, audit, ledgerAnchor |
| orchestrator (incl. dashboard) | clock, cycle, sol, timestamp, scenario*, alerts, metrics, telemetryHistory |

**Communication.** Engines never call each other; all interaction is one of 40 typed events (FIFO, payload-validated,
loop guard, depth cap 8). Tick order: `hazard → water → spice → fleet → security → dashboard`, with a bus drain after each stage.

| Engine | Publishes | Subscribes to |
|---|---|---|
| spice | SPICE_BATCH_READY, CARGO_LOADED, DELIVERY_SETTLED, REBALANCED, THROUGHPUT_CHANGED, ZONE_STATUS_CHANGED | HAZARD_LOCK_ENGAGED/RELEASED, HAZARD_ZONE_EXPOSURE_CHANGED, WATER_SCARCITY_CONSTRAINT, WATER_ALLOCATION_CHANGED, SCENARIO_CHANGED, FLEET_ARRIVED_AT_ZONE, FLEET_DELIVERED, SECURITY_TAMPER_DETECTED, SECURITY_INTEGRITY_RESTORED |
| sandworm | HAZARD_THREAT_LEVEL_CHANGED, WORM_APPROACH, ZONE_EXPOSURE_CHANGED, LOCK_ENGAGED/RELEASED, FIELD_UPDATED, DECOY_CHANGED | SCENARIO_CHANGED, SPICE_REBALANCED, WATER_SCARCITY_CONSTRAINT, SPICE_ZONE_STATUS_CHANGED, FLEET_DISPATCHED |
| water | ALLOCATION_CHANGED, SCARCITY_CONSTRAINT, DEMAND_CHANGED, EMERGENCY, CARGO_LOADED, RESUPPLIED, RECOVERED | HAZARD_LOCK_ENGAGED/RELEASED, SPICE_REBALANCED, SCENARIO_CHANGED, FLEET_ARRIVED_AT_SITE, FLEET_DELIVERED |
| pathfinding | FLEET_DISPATCHED, ROUTE_UPDATED, ARRIVED_AT_ZONE/SITE, DELIVERED, UNIT_HELD/RESUMED/DAMAGED, MISSION_ABORTED, TERRAIN_MODIFIED | HAZARD_FIELD_UPDATED, HAZARD_LOCK_ENGAGED, SCENARIO_CHANGED, TERRAIN_MODIFIED, SPICE_CARGO_LOADED, WATER_CARGO_LOADED, SPICE_BATCH_READY, SPICE_ZONE_STATUS_CHANGED, WATER_EMERGENCY, WATER_ALLOCATION_CHANGED, SECURITY_TAMPER_DETECTED/RESTORED |
| security | SECURITY_RECORDED, ANOMALY_FLAGGED, TAMPER_DETECTED, INTEGRITY_RESTORED | operational events from all other engines (7 distinct types in the traced run) |

**Test coverage.** `engines.test.ts` (25 unit tests, one block per model: optimiser, sandworm, water, crypto/ledger,
A\*); `integration.test.ts` (40: water→spice, worm→all, terrain→A\*, ledger sealing, major event→all, clock, architecture
guarantees, incremental audit, hold/resume/abort/damage); `api.test.ts` (26: auth, validation, CORS, persistence, config);
`frontend.test.tsx` (18) and `cinematic.test.tsx` (21) for UI; `verify-engines.ts` (32 checks).

---

## Phase 2 — Independent functionality

**Isolation (verify:engines [A]):** each engine's tick run alone mutates only its owned slices (sandworm→`sandworm,hazard`,
water→`water`, spice→`zones,harvesters,economy`, routes→`fleet`, security→`audit`); each standalone model returns real
numbers (optimiser 873.5 kg/h, worm index 47, water reserve 73.4%, ledger 8 blocks verified, A\* 23 cells / 63.3 km).

**Validation, permissions and recovery (live API, real server).** All bad input was rejected with a structured 4xx and
**no state change** (water state compared before/after), server healthy afterwards:

| Engine | Checked | Outcome |
|---|---|---|
| clock | speed 9; speed without key | 400 VALIDATION_FAILED; 401 AUTH_REQUIRED |
| water | invalid policy/override; without key | 400; 401; state unchanged |
| sandworm | thumper outside grid; unknown zone lock; viewer | 400; 404 ZONE_NOT_FOUND; 401 |
| spice | negative crawlers; non-boolean autopilot; optimiser preview is public | 400; 400; 200 |
| routes | off-grid solve; bad terrain paint; unknown unit (valid body); bogus prefs | 400; 400; 409 COMMAND_REJECTED; 400 |
| security | audit as viewer; inject as operator; bogus attack as admin; ledger limit 201 | 401; 403 FORBIDDEN; 400; 400 (cap is 200) |
| transport | malformed JSON; 2 MB body | 400; 413 |

My first probe run showed 8 "failures" (4 were my wrong error-code name, 4 wrong assumptions about request shape). None was a defect: error code is
`VALIDATION_FAILED` not `VALIDATION_ERROR`; thumper without `location` toggles by design; recall needs `{recall:boolean}`;
fleet command body is validated before the unit lookup; ledger `limit` is capped at 200. I re-probed with valid bodies
and all matched the designed behaviour.

**Real computation vs presentation.** The dashboards render `SimulationState` streamed from the server (SSE) and issue commands through the API; the earlier verification phases found no client-side simulated metrics, but I did not re-audit every UI component in this pass. Purely visual and not engine-backed: the three cinematic
environments, particles/starfield, lighting, intro and scene dock (cosmetic by design, driven by sim time/storm/alarm only).

---

## Phase 3 — Cross-engine integration (measured)

Full output: `docs/ENGINE_TRACE.txt`.

| # | Question | Measured result |
|---|---|---|
| 1 | Shared state | One state object; ownership enforced by `commit` (throws on violation). Strict-mode runs raised no violations. |
| 2 | Time sync | 120 ticks: 0 tick-continuity violations; `state.timestamp` equals `ctx.timestamp()` every tick; tick 120 → cycle 228, sol 4193. **Note:** `CLOCK_TICK` has no subscribers; engines are synchronised by the tick pipeline and shared clock, not by that event. |
| 3 | Output → input | Water `WATER_ALLOCATION_CHANGED` consumed by spice, pathfinding, security, orchestrator → `SPICE_THROUGHPUT_CHANGED`; hazard lock consumed by spice, water, pathfinding, security, orchestrator → 8 downstream events incl. zone status change, water demand change, **fleet mission aborted**. |
| 4 | Propagation | Verify harness: 19/20 directed engine pairs show a measurable effect, incl. Water→Sandworm (threat 49→39), Security→Spice, Spice→Sandworm (49→46), Routes→Sandworm (49→46). |
| 5 | Scenarios | `SCENARIO_CHANGED` is consumed by **all six** subscribers (spice, sandworm, water, pathfinding, security, orchestrator) for all 5 scenarios. After 25 ticks: storm yield 780.9→585.7; worm_incursion →566.1; harvester_fault →683.9; each sealed in the ledger. Drought and siphon_attack show no yield change at 25 ticks (see observation 2). |
| 6 | Resource constraints | Water EMERGENCY override: throttle 1.00→0.32, yield 780.9→249.8 kg/h, efficiency 0.92→0.29, 5 zones water-limited, water-limiter loss 579.5 kg/h; dashboard raised "Water emergency" and "Production at 29% of potential". Drought over 200 ticks: reserve 38.8%→8.9%→0%, EMERGENCY from ≈t83, yield 642→208→~106 kg/h. |
| 7 | Security/ledger | 4 operator commands produced 10 sealed OPERATION records (operator actions, water allocation, route decisions, hazard lock, terrain edit) plus a spice delivery TRADE; every record carries `refSeq` (causing event), hash and signature. Tamper: chain broken, integrity 97→62%, fleet dispatch suspended; restore: integrity 97%, dispatch resumed (`FLEET_DISPATCHED` follows). |
| 8 | Routes | Painting an in-flight route cell as worm_zone → `TERRAIN_MODIFIED` → `FLEET_ROUTE_UPDATED`, replans 0→1, sealed by security. |

Bus integrity (verify:engines [B]): 3675 deliveries, 3675 expected; 0 rejected payloads, 0 handler errors, 0 loop drops;
4260 records each show exactly their subscribers; causality acyclic, max depth 2; 39/40 event types exercised.

---

## Findings and honest limits

None of these is a blocking defect; none was changed.

1. **`FLEET_UNIT_DAMAGED` is not reached by the scripted exercise** (39/40 event types). It is covered by a white-box test in `integration.test.ts`.
2. **Drought is slow-burn and ends in full depletion.** No yield effect at 25 ticks; by ~83 ticks EMERGENCY, and reserve reaches 0% with the throttle floor holding yield near 106 kg/h through tick 200 (reserve recovers to ~6% at tick 203 via resupply). Behaviour is consistent and propagated, but a demo should run it at 4× or use the storm/worm scenarios for fast visible effects.
3. **Security→Water has no direct influence** (the 1 uncovered pair): the water tanker is deliberately exempt from the ledger freeze so water supply cannot be starved by a security event. Documented design decision.
4. **Tamper's effect on production was not reproduced in my 15-tick trace.** Spice's own reaction to `SECURITY_TAMPER_DETECTED` is a settlement hold (revenue escrow), plus the fleet dispatch freeze. In my window yield was 522 vs 494 kg/h before, and `escrowSolaris` was 0 because no delivery completed in it. The harness's 763→36 kg/h under red-team tamper is a longer-horizon downstream effect I did not re-measure with my script; treat that figure as the harness's, not mine.
5. **`CLOCK_TICK` has no subscribers**; time synchronisation is by pipeline order and shared state (verified), which is a sound design but is not event-driven.
6. Single test environment (Node 22.23, one run each); no load/soak test beyond the earlier perf work.
