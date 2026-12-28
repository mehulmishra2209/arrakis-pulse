# Architecture

Extracted from the technical reference. Source of truth for the structure of ARRAKIS PULSE.


```
 shared/engine/            (pure TypeScript, no I/O; runs identically in tests and on the server)
   events.ts               typed event catalogue, payload validation, EventBus (FIFO, loop + depth guard)
   context.ts              SimContext + OWNERSHIP map: an engine may only write its own state slice
   simulation.ts           Simulation: the ONE state, clock, tick pipeline, operator commands
   engines/
     spiceEngine.ts        production model, field buffers, economy, forecast, optimiser application
     hazardEngine.ts       sandworm tracking, zone exposure bands, HAZARD_LOCK, thumper
     waterEngine.ts        allocation modes, cooling throttle, vaporator sites, resupply
     fleetEngine.ts        live risk field, A* routing, replanning, hold/abort, dispatcher
     securityEngine.ts     seals events into the signed chain, audits, tamper/anomaly events
     dashboardEngine.ts    alerts, health metrics, telemetry
   spiceOptimizer.ts waterModel.ts sandwormModel.ts pathfinder.ts securityLedger.ts crypto.ts
                           the numerical models (preserved and extended, see below)
 server/                   Express: auth, zod validation, SSE stream, persistence, static serving
 src/                      React 18 HUD: renders server snapshots only (no local simulation)
 tests/  e2e/  scripts/
```

**One authoritative state.** The server owns it. The browser receives full snapshots over Server-Sent
Events (and in every command response), tagged with a monotonic `rev`; stale ones are dropped. There
is **no browser-side simulation or fallback**; if the server is unreachable the UI says so and
freezes on the last real state.

**Tick pipeline** (each stage drains the bus before the next runs, so cross-engine reactions finish
deterministically): `clock → hazard → water → spice → fleet → security → dashboard`.
One tick = 15 simulated minutes; wall-clock interval = `ARRAKIS_TICK_MS / speed`. Engines use
simulated time, so identical command sequences give byte-identical state (tested).

**Controlled mutation.** `ctx.commit(engine, key, value)` throws if the engine does not own `key`.
Cross-engine effects therefore *must* be events. **Loop prevention:** an event cannot be
re-published by its own causal descendants, depth is capped, payloads are schema-validated.
Every event carries `causedBy`, so the UI event feed shows causal chains.

### How the engines communicate

| Event (publisher → consumers) | Effect |
|---|---|
| `HAZARD_ZONE_EXPOSURE_CHANGED` (sandworm → spice) | extraction efficiency ×0.85 / 0.6 / 0.35 by worm distance |
| `HAZARD_LOCK_ENGAGED` (sandworm → spice, water, routes, ledger, dashboard) | zone halts and crawlers park · cooling demand re-allocated · outbound haulers aborted and others replanned · lock sealed in ledger · CRITICAL alert |
| `HAZARD_FIELD_UPDATED` (sandworm → routes) | worm positions become a per-cell risk layer; in-flight routes are re-evaluated and replanned |
| `WATER_SCARCITY_CONSTRAINT` / `WATER_ALLOCATION_CHANGED` (water → spice, routes, ledger, dashboard) | spice output × granted/requested cooling · tanker dispatch priority · allocation sealed |
| `SPICE_BATCH_READY` (spice → routes) | dispatcher scores pickup value (stock × price) ÷ route risk |
| `FLEET_ARRIVED_AT_ZONE` → `SPICE_CARGO_LOADED` (routes ↔ spice) | stock moves from the zone buffer onto the hauler |
| `FLEET_DELIVERED` → `SPICE_DELIVERY_SETTLED` (routes → spice → ledger) | depot reserve and revenue change **only on physical delivery**; delivery is a scored, signed TRADE block |
| `SPICE_REBALANCED` (spice → water, sandworm, ledger) | optimiser's cooling need is allocated; seismic picture refreshed |
| `TERRAIN_MODIFIED` (routes → routes, ledger) | all moving units re-run A* |
| `SECURITY_TAMPER_DETECTED` (security → routes, dashboard) | fleet dispatch frozen until integrity is restored |
| `SCENARIO_CHANGED` (orchestrator → all five engines) | storm drag, incursion target, drought, fault, siphon |

Example (tested): worm approaches → `HAZARD_WORM_APPROACH` → `HAZARD_LOCK_ENGAGED` → spice zone locks →
`WATER_DEMAND_CHANGED` → fleet aborts/diverts → ledger records `HAZARD_LOCK` with `refSeq` = the event id →
dashboard raises the alert. All programmatic; nothing is scripted animation.

### Security model (what it does and does not give you)

- **SHA-256 hash chain**: tamper-*evident*. Edit, reorder or delete a block and verification fails.
- **HMAC-SHA256 signatures**, key held only by the server and never present in the client bundle
  (`npm run check:secrets` enforces this, and has been shown to fail on a planted leak).
  A shared-secret MAC authenticates to key holders; it is **not non-repudiation** (that needs public-key signatures).
- **Head anchor** detects truncation/replacement *if the anchor survives*. It is stored in the same
  state file, so an attacker who can rewrite the file **and** has the signing key defeats it; a
  separately-held anchor (e.g. external log) would be needed for stronger guarantees.
- **Auth**: static bearer tokens → roles `viewer < operator < admin`; constant-time comparison.
  No user accounts, rotation or TLS termination: run behind HTTPS for anything beyond a local demo.
- **Validation** (zod, strict, bounded) on every body; 64 KB body limit; per-client rate limit;
  CORS allow-list (own origin always allowed); CSP/nosniff/frame-deny headers; SSE connection cap.
- Every operator action is written to the ledger with the caller's role.


## Related documents

- [Hybrid architecture audit](../HYBRID_ARCHITECTURE_AUDIT.md)
- [Five-engine integration report](../FIVE_ENGINE_INTEGRATION_REPORT.md)
- [Security integration](../SECURITY_INTEGRATION.md)
- [Hazard integration](../HAZARD_INTEGRATION.md)
- [Pathfinding integration](../PATHFINDING_INTEGRATION.md)
- [Spice integration](../SPICE_INTEGRATION.md)
- [Traceability matrix](../TRACEABILITY_MATRIX.md)
