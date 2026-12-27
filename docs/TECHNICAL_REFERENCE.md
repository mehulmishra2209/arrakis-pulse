# ARRAKIS PULSE — Technical reference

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

## For judges: run it in 60 seconds

```bash
npm install
npm run dev     # no configuration needed; open http://localhost:5173
```

The terminal prints an **operator** and an **admin** sign-in link (`npm run keys` prints them again). Dev keys are generated
automatically and never leave the server's `data/` folder. (`npm start` is the production mode and refuses to run without keys you set yourself; see below.)

No key is needed to *watch* the app. Open the operator link to control it. A 3-minute talk track is in [docs/DEMO_SCRIPT.md](DEMO_SCRIPT.md).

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

## Live environment (optional)

By default every condition comes from the simulator. **Live environment** mode lets *real desert weather* drive the environmental
scenarios; worms, spice, trades and the fleet always stay simulated (there is no real-world source for them).

- Click the **Environment** badge in the top bar, then **Use live weather** (operator key). Pick a site: Rub' al Khali, Central Sahara, Gobi or Mojave.
- Real gusts of 45 km/h or more start the **Coriolis storm** scenario (intensity scales with the gusts). Temperature of 42 °C or more with humidity of 15 % or less starts **drought**.
  Calm weather leaves the simulation nominal, but the live readings are still shown.
- **Fallback:** if the weather service cannot be reached or returns bad data, the badge shows `FALLBACK`, the simulator takes over and the app keeps working.
- **Safety:** off by default; fixed weather host and a fixed site list (no user-supplied URLs); a scenario an operator chose is never overridden; scenario changes are sealed in the ledger like any other action.
- Start with it on: `ARRAKIS_LIVE_DATA=true npm run dev`. Check your connection to the real service first: `npm run live:check`.

**What is verified and what is not.** The decision logic, the fallback, the operator-override rule, the API and the UI are covered by automated tests (25 server + 4 UI) and a 15-check real-browser run against a *local stand-in* for the weather service (`e2e/fake-weather.mjs`).
The connection to the real Open-Meteo service could **not** be exercised from the build environment (its network is restricted), so run `npm run live:check` on your own machine before you claim live data in a demo.

## Hybrid replay of stored real data (Water pilot)

Besides live weather, the Environment dialog can **replay a stored, validated weather window** (REPLAY) or replay it with an operator **what-if** (HYBRID). The **Water** and **Hazard** engines use it so far; the default SIMULATED mode is unchanged and byte-identical to the frozen baseline (`npm run golden`).

- Get real data on a machine with internet: `npm run data:fetch`, then `npm run data:verify`. Real data has **not** been fetched in the build environment.
- Every value is tagged OBSERVED, DERIVED, SIMULATED or PREDICTED (symbol plus word). The synthetic test fixture (`ARRAKIS_ALLOW_FIXTURES=true`) is always labelled "NOT REAL DATA".
- The **Hazard** engine also uses it: real wind, humidity and temperature add noise to the seismic sensors and drive a dust/heat atmosphere index. Sandworms stay SIMULATED and are never moved by weather data. ERA5 values are labelled REANALYSIS.
- The **Pathfinding** engine can also use a stored real elevation window (`npm run terrain:fetch`): steep or rough ground costs more to cross. Elevation, slope and relief are labelled DERIVED; routes, costs and fleet decisions stay SIMULATED, and relief never changes worm risk, hold thresholds or the fictional terrain classes: while relief is on, Hazard runs in a relief-blind reference world, so sensors hear that world's vehicles (the hazard outputs equal a SIMULATED run at the end of every tick). A restart drops relief (`reference-unavailable`); re-enable it. **No real terrain has been fetched or verified in the build environment.**
- Details: `docs/HYBRID_ARCHITECTURE_AUDIT.md`, `docs/HAZARD_INTEGRATION.md`, `docs/PATHFINDING_INTEGRATION.md`, `docs/SPICE_INTEGRATION.md`, `docs/REAL_DATASET_CATALOG.md`. Checks: `npm run check:hybrid`, `npm run check:hazard`, `npm run check:terrain`, `npm run mutation:hazard`, `npm run mutation:pathfinding`.

## Signing in as an operator

Anyone can open the app and **view** it (read-only). Controlling the simulation needs an operator key; the red-team ledger controls need the admin key.

**Development (`npm run dev`)** – nothing to configure. On first start the server generates keys into `data/.dev-secrets.json` (mode 0600, git-ignored) and prints sign-in links. To see them again at any time:

```bash
npm run keys            # prints operator/admin keys + one-click sign-in links (disabled when NODE_ENV=production)
```

Open the operator link (`http://localhost:5173/#access=<key>`), or click **Access** (or **Enter key** in the read-only banner) and paste the key. The key lives in the URL fragment (never sent to the server), is kept in `sessionStorage` for that tab only, and survives module navigation and reloads. A wrong key shows an error and changes nothing.

**Your own keys (dev or demo)** – put them in `.env` (loaded automatically; real environment variables win):

```bash
ARRAKIS_OPERATOR_TOKEN=<12+ random chars>
ARRAKIS_ADMIN_TOKEN=<12+ random chars, different>
ARRAKIS_LEDGER_SECRET=<16+ random chars>
```

**Production (`npm start`)** – the three variables above are mandatory; the server refuses to start without them. There are no built-in default credentials anywhere. Generate keys with `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.

## Cinematic command centre

Three procedural environments (no photographic assets) sit behind the HUD and follow the **simulation clock**,
not the wall clock: sun/moons/stars, dusk glow, storms and the alarm tint all come from server state.

| Scene | Used by (Auto) | What it shows |
|---|---|---|
| **Desert** | Spice, Water | layered dunes, drifting dust, twin moons, sun arc, storm haze |
| **Mountain** | Sandworm, Routes | ridges with atmospheric perspective, drifting clouds, mist, contours |
| **Galaxy** | Grand Command, Security | nebulae, distant galaxies, Arrakis limb with a terminator, orbital rings advancing with the sim clock |

- **Scene dock** (bottom): Auto / Desert / Mountain / Galaxy, effect level Full / Lite / Off, and *Intro* replay.
- **Hotkeys:** `1`–`6` modules, `A` `D` `M` `G` scenes (ignored while typing or when a dialog/intro is open).
- **Effect levels:** *Full* = animated canvases + CSS motion; *Lite* = static scenery; *Off* = flat gradients (also the default
  with `prefers-reduced-motion`). Full automatically steps down if the frame guard detects sustained slow frames, unless you chose a level.
  Preference is stored in `localStorage`; `?fx=` and `?scene=` URL parameters override it. `?intro=0` (skip onboarding) is a **test/development facility only**: it works on the Vite dev server, or on a server started with `ARRAKIS_ONBOARDING_BYPASS=true` (off by default and never needed in production); the top bar then shows "Test mode".
- **Opening sequence:** awakening, the ARRAKIS PULSE title reveal, the mission, then **"Identify yourself, operator."**, a welcome, and finally a boot checklist read from the live server (ledger state, clock, five engines). **A valid operator name is mandatory**: letters (any language), spaces, hyphens and apostrophes, 2–24 characters, starting with a letter; digits and other symbols are refused with an inline message. `Skip scenes` (or `Esc`) jumps to identification, but there is no guest path and `Esc` cannot leave onboarding until a name is saved. The name is kept in `localStorage` for convenience only (it is an onboarding requirement, **not authentication**; roles still come from bearer tokens); a missing, corrupted or hand-edited stored name is discarded and the person returns to the name screen with a notice. If the animated opening ever throws, a plain name form takes over. Shown once per tab session. With `prefers-reduced-motion` the scenes do not auto-advance and their animations are off.
- **Operator identity:** the name (2–24 letters, numbers, spaces and `. ' _ -`) is validated, stored in `localStorage` (`arrakis.operator`), shown in the top bar and changeable there or from the welcome screen. It is a **display name only**: it grants no access. Authority still comes only from the server-checked access key and its role. A corrupt stored value is ignored.
- **Transitions:** scene changes play a dark veil, never a bright frame (asserted by a pixel test: no white-ish frames, bright-frame mean < 190).

Measured on a single-core software-rendered headless Chromium (worst case, see `docs/FINAL_VERIFICATION.md`):
Full ≈ 11–15 % CPU at a steady 16.7 ms frame interval; Lite/Off ≈ 1.5–6 %.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | API + Vite dev server |
| `npm run build` | type-check, then production client build into `dist/` |
| `npm start` | production server (needs the three secrets in env) |
| `npm run typecheck` | `tsc --noEmit` (strict) |
| `npm run audit:runtime` | 109 checks against the *running* server over HTTP and the live event stream (needs `npm run build`); report in [docs/RUNTIME_AUDIT.md](RUNTIME_AUDIT.md) |
| `npm test` | 630 tests in 30 files: engines, integration, cross-engine, API/auth/config, security, hybrid data, frontend + cinematic + engine visuals (jsdom) |
| `npm run check:secrets` | fails if the client bundle contains signing material or the SHA-256/crypto module |
| `npm run verify` | typecheck + tests + build + secret check |
| `npm run keys` | development only: print the operator/admin keys and sign-in links |
| `npm run verify:engines` | 32 executed checks on the five engines and the bus; writes `docs/ENGINE_INTEGRATION_REPORT.md` |
| `npm run audit:trace` | read-only cause→effect trace through the real simulation; writes `docs/ENGINE_TRACE.txt` |
| `npm run e2e` | real-browser suites: controls, map/security, operator workflows, live and hybrid data, phone, terrain, and the page-by-page audit `e2e/audit.mjs` (needs Chrome: set `CHROME_PATH`, or install `@sparticuz/chromium`; `E2E_ONLY=audit npm run e2e` runs one suite) |
| `npm run e2e:cinematic` | intro, scene switching, transitions, effect levels, scenery coverage, and WCAG contrast per scene |
| `npm run e2e:perf` | frame time / CPU per scene × effect level; `node e2e/run-cinematic.mjs perf:modules` measures every page with the simulation running |
| `node e2e/pages-shots.mjs <dir>` | screenshots of every page at desktop, tablet landscape and tablet portrait |
| `npm run e2e:shots` | regenerates `docs/screenshots/` |
| `npm run check:hybrid` / `check:hazard` / `check:terrain` / `check:spice` | start the real server and verify the Water, Hazard, Pathfinding-relief and Spice pathways over HTTP (fixtures only; see real-data status) |
| `npm run check:security` | 24 runtime checks: auth, admin-only reset, rejection monitor, signed state, rollback, legacy migration, trusted proxy |
| `npm run check:integration` | 22 runtime checks: one incident across all five engines through the API, with permission boundaries |
| `npm run state:sign` | one-time migration of an old unsigned `state.json` (see `docs/SECURITY_INTEGRATION.md`) |
| `npm run mutation:security` / `mutation:spice` / `mutation:isolation` / `mutation:integration` | inject one defect at a time and require a test to fail (long; run detached) |
| `npm run golden` | reproduces the SIMULATED golden fingerprint (`stateSha256 7f35bdf3…adf3c`) |
| `npm run data:fetch` / `data:verify` / `terrain:fetch` / `terrain:verify` | **real-data pathway: run on a machine with internet.** Verification is PENDING until you do |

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
| `ARRAKIS_DATA_DIR` | `data` | Where the signed `state.json`, `state.counter`, `ledger.verified.json` (and dev secrets) live, mode 0600. See `docs/SECURITY_INTEGRATION.md` |
| `ARRAKIS_TRUST_PROXY` | off | Behind a reverse proxy only: hop count `1`-`5` or a list of proxy IPs/CIDRs. `true` is refused |
| `ARRAKIS_PERSIST` | `true` | Persist/restore state across restarts. State is HMAC-signed; an edited, rolled-back or unsigned file is refused (migrate an old file once with `npm run state:sign`) |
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
| `POST /sim/start · resume · pause · step` | operator | clock control (`step` only while paused) |
| `POST /sim/reset` | **admin** | wipes the ledger chain, event log and saved state files (was operator before the security phase; operators now get 403) |
| `POST /sim/speed` `{speedMultiplier: 1\|2\|4}` | operator | takes effect immediately |
| `POST /sim/scenario` `{scenario, config?}`; `PATCH /sim/scenario-config` | operator | nominal, coriolis_storm, harvester_fault, siphon_attack, worm_incursion, drought |
| `POST /spice/apply`, `/spice/autopilot` | operator | apply optimiser / autopilot |
| `POST /sandworm/thumper`, `/sandworm/recall`; `POST /zones/:id/lock` | operator | hazard response |
| `POST /water/policy`, `/water/override` | operator | resource allocation |
| `POST /fleet/recalculate`, `/fleet/prefs`, `/fleet/:id/command`, `/fleet/:id/dispatch` | operator | fleet management |
| `POST /pathfinding/terrain`, `/pathfinding/terrain/reset` | operator | edit hazard/terrain map |
| `GET /security/rejections` | operator | last 50 rejected requests and warnings (in memory; no tokens or bodies) |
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

Current, per-suite results are in [`docs/FIVE_ENGINE_INTEGRATION_REPORT.md`](FIVE_ENGINE_INTEGRATION_REPORT.md). Related documents:
[`docs/TRACEABILITY_MATRIX.md`](TRACEABILITY_MATRIX.md) (requirement to evidence, with Partial/Missing/Planned items),
[`docs/SECURITY_INTEGRATION.md`](SECURITY_INTEGRATION.md) (signed state, rollback limits, replay, TLS, trusted proxy, admin-only reset),
[`docs/SPICE_INTEGRATION.md`](SPICE_INTEGRATION.md), [`docs/HAZARD_INTEGRATION.md`](HAZARD_INTEGRATION.md), [`docs/PATHFINDING_INTEGRATION.md`](PATHFINDING_INTEGRATION.md).

| Layer | Result at the final integration commit |
|---|---|
| `tsc --noEmit` (strict) | clean |
| `npm test` | **630 / 630** passed (30 files; 589 before the opening-sequence work, 41 added) |
| `npm run golden` | unchanged: `stateSha256 7f35bdf3…adf3c`, `eventsSha256 876a246d…6481` |
| `verify:engines`, `audit:runtime` | 32 / 32, 109 / 109 |
| `check:hybrid`, `hazard`, `terrain`, `spice`, `security`, `integration` | 18, 22, 26, 29, 24, 22 checks passed |
| Mutation suites (integration, security, spice, isolation) | 21/21, 42/42, 32/32, 31/31 caught (run in the integration phase; no engine or server source has changed since) |
| Cinematic phase mutants (client): 5 engine-visual mutants, 2 dialog-focus mutants | 7/7 caught |
| Browser e2e (all suites, incl. the new page audit) | **357** checks passed, 0 failed (the audit suite alone: 114) |
| Browser cinematic / contrast / perf | 30 checks passed / 0 samples below 4.5:1 (worst 4.83:1; samples hidden under the fixed dock are skipped and counted) / 16.7 ms median frame in every scene and effect level |
| `npm audit --omit=dev` | 0 vulnerabilities |
| **Real ERA5 / Copernicus data** | **NOT verified.** `data:verify` and `terrain:verify` report PENDING. No dataset was fetched in the build environment; every hybrid test uses a labelled synthetic fixture or an in-memory test double. Run the four `data:` / `terrain:` commands locally before making any real-data claim |

## REAL ENVIRONMENTAL DATA ACQUISITION

**Status: IMPLEMENTED (tooling and offline tests). PENDING (live provider retrieval and independent verification). FUTURE (real-versus-simulated comparison, wider geographic validation).** No real ERA5 or Copernicus file has been verified in this build, and the shipped demo runs on SIMULATED data. Nothing synthetic is ever labelled real.

**Sources.** Weather: ERA5 hourly reanalysis (REANALYSIS) from the official Copernicus Climate Data Store (2 m temperature and dewpoint, 10 m wind and gust, precipitation; relative humidity is derived). Terrain: Copernicus DEM GLO-30 tiles (DERIVED relief: elevation, slope, roughness). Sandworm activity, fleet and spice economy stay SIMULATED.

```
Copernicus CDS -> ERA5 NetCDF -> Extraction + unit validation -> Project dataset -> Environmental engine -> Dashboard
Copernicus DEM -> GeoTIFF tiles -> Terrain processing -> Terrain dataset -> Terrain engine -> Route and risk intelligence
```

**Modes.** SIMULATED: all inputs generated by the engines. REPLAY: stored environment dataset played back. HYBRID: stored environment drives Water and Hazard inputs, the rest stays simulated. REAL_RELIEF: routes use Copernicus-derived relief; costs and fleet remain simulated. Modes are chosen explicitly and shown in the UI; none is selected silently.

**Integrity.** Downloads are stored unchanged with SHA-256, units are checked exactly, missing values stop the build (no gap-filling), and `npm run data:verify` / `npm run terrain:verify` re-check hashes and provenance. NetCDF is read with `h5netcdf`.

**Run it (Windows, PowerShell):** follow [`docs/REAL_DATA_ACQUISITION_WINDOWS.md`](REAL_DATA_ACQUISITION_WINDOWS.md). Credentials live only in `%USERPROFILE%\.cdsapirc` and are never committed or zipped. Catalog: [`docs/REAL_DATASET_CATALOG.md`](REAL_DATASET_CATALOG.md). Verification report: [`docs/REAL_DATA_VERIFICATION_REPORT.md`](REAL_DATA_VERIFICATION_REPORT.md).

**Why it matters.** Once real files are verified, simulated and real inputs can be compared side by side, which is the basis for validating the model beyond one region.

## Cinematic phase

Every page has its own environment (palette, ambient layer, entry transition), and the four engine pages lead with a visual drawn from live state: the spice extraction field, the sandworm seismic waterfall, the water flow diagram and the ledger chain. Details, the functional audit, defects found and measured performance are in [`docs/CINEMATIC_PHASE_REPORT.md`](CINEMATIC_PHASE_REPORT.md). Before/after images are in `docs/screenshots/`.

## Limitations (please read)

- **Single process, in-memory authority**; no horizontal scaling or multi-user conflict resolution beyond last-write.
- **Ledger grows ~1 block per tick** and is persisted as one JSON file; there is no compaction/rotation.
- Anchor and chain share a trust domain (see Security model). Tokens are static; no TLS, accounts or rotation.
- The simulation is a **stylised model**, not calibrated physics. Reservoirs are scaled down (13 kL total) so
  dynamics are visible on a demo timescale.
- Browser testing used headless Chromium 158 on Linux (software rendering); Safari/Firefox, GPU rendering and real touch
  input were not tested. Screenshots are generated, not diffed (no automated visual-regression tests). Cinematic scenery is procedural SVG/canvas
  (no photographic assets); the star field and storm run at ≈30 fps and pause when hidden.
- The `e2e*` scripts need a Chrome binary (`CHROME_PATH`) and are not part of `npm test`. Their server runs with the request rate limit raised (test traffic only; the limiter has its own unit test).
