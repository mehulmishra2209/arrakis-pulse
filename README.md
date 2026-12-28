# ARRAKIS PULSE — The Spice & Sand Protocol

A five-engine command system for an interconnected desert civilisation (Hackathon Track 2).
Spice economy, sandworm hazard, water, ledger security and pathfinding are **one simulation**:
they share a single authoritative state on the server and talk only through a typed event bus.

| Pillar | Engine | Core method |
|---|---|---|
| Predictive analytics | Spice economy | per-zone yield model, loss attribution, 12-cycle forecast with confidence band |
| Resource optimisation | Spice optimiser + Water | constrained crawler allocation; cooling-water allocation modes |
| Intelligent pathfinding | Route command | risk-weighted A* over live terrain and a live worm-risk field |
| Data security & integrity | Ledger security | SHA-256 hash chain + HMAC-SHA256 signatures + head anchor |
| Interactive simulation | Orchestrator + UI | server clock, scenarios, operator controls, cinematic HUD |

## Quick start

Requires Node 20+ (developed and tested on Node 22.23 only).

```bash
npm install

# Development: API on :4100 + Vite HUD on :5173 (hot reload)
npm run dev
#   The API prints operator/admin URLs of the form http://localhost:5173/#access=<token>.
#   Open the operator URL to control the simulation. (The token is in the URL *fragment*,
#   is never sent to a server, and is removed from the address bar immediately.)

# Production-style single process (serves the built client and the API on :4100)
cp .env.example .env     # then edit; export the three required variables (see below)
npm run build
npm start                # http://localhost:4100  — enter your key via the "Access" button
```

Opening the app without a key gives a read-only live view. Controls that need a role are visibly
disabled with a tooltip, never silently inert.

**Demo script (≈2 min):** Start → Scenario ▸ *Worm Incursion* → watch Overview: worm approaches, zone
locks, spice output drops, cooling demand falls, haulers divert, ledger seals every step, alerts
fire → Sandworm ▸ *Place thumper* to lure it off → lock releases. Then Scenario ▸ *Drought* and watch
Water → Spice throttling, tanker dispatch and EMERGENCY mode. Security ▸ (admin key) *Tamper with a
stored block* → detection, dispatch freeze, restore.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | API + Vite dev server |
| `npm run build` | type-check, then production client build into `dist/` |
| `npm start` | production server (needs the three secrets in env) |
| `npm run typecheck` | `tsc --noEmit` (strict) |
| `npm test` | 92 tests: engines, integration, API/runtime/persistence, frontend (jsdom) |
| `npm run check:secrets` | fails if the client bundle contains signing material or the SHA-256/crypto module |
| `npm run verify` | typecheck + tests + build + secret check |
| `npm run e2e` | real-browser suites against a throw-away production server (needs Chrome: set `CHROME_PATH`, or install `@sparticuz/chromium`) |

There is no linter configured in this project; strict TypeScript is the static gate.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `ARRAKIS_LEDGER_SECRET` | *required in production* (dev: generated) | HMAC key for ledger block signatures, ≥16 chars. Server-only. |
| `ARRAKIS_OPERATOR_TOKEN` | *required in production* | Bearer token for the `operator` role, ≥12 chars |
| `ARRAKIS_ADMIN_TOKEN` | *required in production* | Bearer token for `admin` (operator + red-team ledger controls); must differ |
| `ARRAKIS_VIEWER_TOKEN` | unset | Read-only token; only meaningful with `ARRAKIS_PUBLIC_READ=false` |
| `ARRAKIS_PUBLIC_READ` | `true` | `false` ⇒ reading state/stream also needs a token |
| `PORT` / `HOST` | `4100` / `127.0.0.1` | Use `HOST=0.0.0.0` to serve your LAN (put TLS in front for anything beyond a demo) |
| `ARRAKIS_ALLOWED_ORIGINS` | localhost:5173/4100 variants | Extra browser origins allowed by CORS. The server's own origin is always allowed |
| `ARRAKIS_DATA_DIR` | `data` | Where `state.json` (and dev secrets) live, mode 0600 |
| `ARRAKIS_PERSIST` | `true` | Persist/restore state across restarts |
| `ARRAKIS_AUTOSTART` | `true` | Start ticking on a *fresh* boot. Reset always leaves the sim paused |
| `ARRAKIS_TICK_MS` | `2000` | Real ms per tick at 1× (4× ⇒ ¼ of this) |
| `ARRAKIS_RATE_LIMIT` | `240` | Mutating requests / minute / client |
| `ARRAKIS_MAX_STREAMS` | `64` | Concurrent live streams |

In production the server **refuses to start** without the three secrets. In development they are
generated once and stored in `data/.dev-secrets.json` (0600) so the persisted ledger keeps verifying.

## Architecture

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

## API (all under `/api`)

Responses: success `{ ok: true, result, state }` (mutations return the fresh snapshot); failure
`{ ok: false, error: { code, message, details? } }`. **Read** = no token by default.

| Method & path | Role | Purpose |
|---|---|---|
| `GET /health`, `/whoami` | – | liveness; caller role |
| `GET /state`, `GET /stream` (SSE `snapshot`) | read | authoritative snapshot / push stream |
| `GET /security/ledger?offset&limit` | read | paged chain (≤200) + audit |
| `GET /pathfinding/grid`; `POST /pathfinding/solve` | read | live terrain; stateless route solve |
| `POST /spice/optimize` | read | optimiser preview (no side effects) |
| `POST /sim/start · resume · pause · step · reset` | operator | clock control (`step` only while paused) |
| `POST /sim/speed` `{speedMultiplier: 1\|2\|4}` | operator | takes effect immediately |
| `POST /sim/scenario` `{scenario, config?}`; `PATCH /sim/scenario-config` | operator | nominal, coriolis_storm, harvester_fault, siphon_attack, worm_incursion, drought |
| `POST /spice/apply`, `/spice/autopilot` | operator | apply optimiser / autopilot |
| `POST /sandworm/thumper`, `/sandworm/recall`; `POST /zones/:id/lock` | operator | hazard response |
| `POST /water/policy`, `/water/override` | operator | resource allocation |
| `POST /fleet/recalculate`, `/fleet/prefs`, `/fleet/:id/command`, `/fleet/:id/dispatch` | operator | fleet management |
| `POST /pathfinding/terrain`, `/pathfinding/terrain/reset` | operator | edit hazard/terrain map |
| `POST /security/audit` | operator | full verification |
| `POST /security/inject` `{kind: tamper\|siphon\|restore}` | **admin** | red-team controls |
| `POST /alerts/ack`, `/alerts/ack-all` | operator | acknowledge alerts |

**Changes from the previous API:** the browser-side simulation and `localStorage`-style fallback are gone;
`/api/sim/toggle` is replaced by explicit `start/pause/resume/step`; all mutations now require a token;
bodies are strictly validated; snapshots carry `rev`/`epoch`; the ledger in snapshots is windowed (use
`/security/ledger` for the full chain).

## Modified/new files (summary)

- **New engine layer:** `shared/engine/{events,context,initialState,simulation}.ts`, `shared/engine/engines/*`.
- **Preserved & extended models:** `spiceOptimizer.ts` (unchanged), `sandwormModel.ts` (detection radius,
  forced target, extra sources, freeze), `waterModel.ts` (shared flow function, honest forecast, throttle),
  `pathfinder.ts` (binary-heap A*, live risk layer, path summaries), `securityLedger.ts` (injected signer,
  operation records, anchor, incremental audit), `crypto.ts` (real HMAC; **no embedded secret**).
- **New server:** `server/{app,auth,config,errors,persistence,runtime,schemas,index}.ts`.
- **New client:** everything in `src/` (rebuilt), `index.html`, self-hosted fonts via `@fontsource`.
- **Tests / tooling:** `tests/*`, `e2e/*`, `scripts/check-bundle.ts`, `.env.example`, `.gitignore`.

## Previously identified problems and how each was addressed

| Finding | Resolution | Verified by |
|---|---|---|
| Engines mostly isolated | event bus + ownership map; 11 cross-engine event flows | `integration.test.ts` A–F |
| Water never affected spice | cooling throttle multiplies output; drought drives NORMAL→CONSERVE→EMERGENCY | Test A (3 tests) |
| Security/Pathfinding isolated | ledger seals deliveries, hazards, water, routes, operator actions; routing consumes hazard/spice/water/security | Tests B, C, D |
| No central bus / diverging state | one server state, rev-ordered snapshots, no browser fallback | frontend + API tests |
| Signing secret in browser | HMAC key server-only, injected signer; bundle scan | `check:secrets`, API leak test |
| Weak auth/validation, open CORS | roles, zod, allow-list, rate limit | `api.test.ts` |
| Static pathfinding | live per-cell worm risk, storm cells, replanning, holds, damage | Test C |
| Speed control broken | server timer reschedules on change | runtime fake-timer tests |
| Misleading water forecast | shared mass-balance; optimised ≥ current; explicit `emptyAtDay` | `engines.test.ts` |
| Fleet reset / storm config defects | parked-state model (faults survive recall); configured vs effective settings; storm intensity honoured | Test E |
| No persistence / serving path | atomic 0600 snapshots, tamper check on load; `npm start` serves `dist/` | persistence tests |

Additional defects found and fixed during this work: ledger audit cost grew linearly with chain length
(76 ms/tick at 4k blocks → now ~2 ms, flat; detection preserved and tested); same-origin requests were
rejected by CORS on non-default ports; releasing a water override stepped down one mode per tick;
`act()` could not distinguish "ok, no payload" from failure (scenario dialog never closed); chart gradient
ids with spaces rendered black; planner click semantics were ambiguous; two dependency advisories
(`zod`, test tooling) resolved by upgrade (`npm audit`: 0 vulnerabilities).

## Verification results (executed, not assumed)

- `npm run verify`: typecheck ✔ · **92 tests** across 4 files ✔ **630/630 TESTS PASSED**  **✔**· build ✔ (≈242 KB JS, ≈76 KB gzip; fonts self-hosted) · bundle secret scan ✔
- Real-browser E2E (headless Chromium 158): 2 suites ✔: viewer lock-out, start/pause/step, 4× speed measured
  (≥8 ticks per 1.5 s), scenario dialog → real HAZARD_LOCK visible on Overview/Spice, alert ack, water
  override, terrain painting through the UI, route planning, audit, confirm-reset, **no console errors**
  (one deliberate 401 probe is counted and asserted).
- Responsive: zero horizontal overflow on all 6 modules at 1600×900, 1366×768, 1024×768 and 820×1180.
- Mutation checks: deliberately breaking stale-snapshot rejection and role gating makes the corresponding
  frontend tests fail.

## Limitations (please read)

- **Single process, in-memory authority**; no horizontal scaling or multi-user conflict resolution beyond last-write.
- **Ledger grows ~1 block per tick** and is persisted as one JSON file; there is no compaction/rotation.
- Anchor and chain share a trust domain (see Security model). Tokens are static; no TLS, accounts or rotation.
- The simulation is a **stylised model**, not calibrated physics. Reservoirs are scaled down (13 kL total) so
  dynamics are visible on a demo timescale.
- Browser testing covered headless Chromium at four viewport sizes only; Safari/Firefox and real touch
  input were not tested. No automated visual-regression tests. Cinematic scenery is procedural SVG/canvas
  (no photographic assets); the star field and storm run at ≈30 fps and pause when hidden.
- `npm run e2e` needs a Chrome binary and is not part of `npm test`.

## 🎥 Project Demonstration

Watch the working Arrakis Pulse prototype demonstration:

[▶ Watch the Arrakis Pulse Demo](https://drive.google.com/file/d/1n4wOBSWdl29mwEXtJS8Ghxrb4KWGSOwY/view?usp=drive_link)

The demonstration showcases the interactive simulation, command interface, environmental events, resource intelligence engines, and system activity.
