# Runtime verification audit

**Scope.** The *running* application, not the code or the unit tests. `scripts/runtime-audit.mjs` starts the production server as a separate process, drives it only through its public HTTP API and the Server-Sent Events stream, and reads results back from live state, the event log (`seq`, `causedBy`, `depth`, `consumedBy`) and the ledger. The simulation is advanced one tick at a time (`POST /api/sim/step`) so ordering can be checked deterministically.
Run it yourself: `npm run build && npm run audit:runtime` (about one minute).

**Result on the final build: 109 / 109 checks passed.** Baseline for comparison: `tsc` clean, 169 / 169 automated tests (7 files), 32 / 32 engine-integration checks, 106 real-browser checks plus 30 cinematic checks.
(The brief quoted 138 tests; the current suite has 169 because the live-environment and authentication work added tests.)

## What was checked

| Area | Checks | What they prove |
|---|---|---|
| **A. Runtime and API** | 24 | Health, state shape, security headers, static client, 404 / bad JSON / 413 / CORS refusal; 18 operator endpoints reject missing and wrong keys, admin endpoint rejects the operator key; 23 invalid bodies and 5 invalid route requests all return 400 and change nothing; the SSE stream sends an immediate snapshot, then monotonic `rev`, constant `epoch`, advancing ticks; a pause shows up in the stream in under a second; stream equals `GET /api/state`; reconnect gets a fresh snapshot. |
| **B1 Spice** | 12 | Optimiser honours its constraints and is monotone in crawlers; preview is read-only; apply emits `SPICE_REBALANCED`; manual lock is idempotent (no duplicate event), locked zone produces exactly 0 while others keep producing; unknown zone is 404; delivered total never decreases. |
| **B2 Sandworm** | 6 | Threat index stays 0..100; thumper state and decoy event; 60 ticks of incursion keep every worm on the map and finite. |
| **B3 Water** | 8 | Reserve % equals litres / capacity, reservoirs sum to the total; policy applies exactly; EMERGENCY override reaches Spice (781 to 250 kg/h); 150 ticks of drought never push water below 0 or above capacity. |
| **B4 Ledger** | 7 | Every page returns contiguous blocks; **every block's `prevHash` equals the previous block's hash** (verified independently of the server's own audit); ids unique; 64-hex hashes and signatures present; pagination limits enforced; siphon attack is flagged. |
| **B5 Route and fleet** | 11 | A* path is connected, on-grid, start to goal; never riskier than the shortest path (18 vs 32.4); all three algorithms solve; start = goal is handled; terrain edit changes the next route and resets cleanly; HOLD really stops the unit and RELEASE moves it again. |
| **C. Cross-engine** | 38 | See the chains below. |
| **D. Negative (in-process)** | 7 | Unknown event type, wrong-typed payload and non-object payload are rejected and counted; an engine writing another engine's slice throws; rejected writes leave state untouched; a throwing handler does not stop the tick loop and is reported. |

## Verified cross-engine chains (one cause, every effect read from live state)

1. **Sandworm to Spice, Fleet, Ledger, Dashboard.** `worm_incursion` is set once. The server raises a `HAZARD_WORM_APPROACH`, then `HAZARD_LOCK_ENGAGED` (event #2667). Spice emits its zone-status change with `causedBy = 2667`; the lock event lists `spice, water, pathfinding, security, orchestrator` as consumers; Fleet aborts a mission afterwards; the ledger contains a block with `refSeq = 2667`; an alert points at event 2667; engine health for Spice turns non-NOMINAL.
2. **Water to Spice.** Drought, then (after 40 ticks) `WATER_SCARCITY_CONSTRAINT` from the water engine, consumed by Spice, followed in the same tick by `SPICE_THROUGHPUT_CHANGED` with limiter WATER. Traced end to end: reserve 38.8 % to EMERGENCY at tick 51, efficiency 88 % to 14 %, yield 781 to about 125 kg/h, tanker resupplies visible as recoveries.
3. **Security to Fleet to Economy to Spice, and back.** Tamper: integrity 97 % to 62 %, dispatch suspended, revenue held in escrow, then (over ~30 ticks, because hauling is frozen and field buffers fill) Spice output efficiency collapses to 18 % with a transport loss. Restore: chain intact, dispatch resumes immediately, escrow released; Spice needs about 8 ticks to drain its full buffers before all five engines read NOMINAL.
4. **Ordering, duplicates, accounting.** Across 182 events: `seq` unique and strictly increasing, tick never decreases, every `causedBy` points to an earlier event, maximum causal depth 2 (cap 8), only known sources and consumers, 0 rejected, 0 loop-guard drops; all five engines both publish and consume; the ledger never seals the same (category, refSeq) twice.
5. **Concurrency.** 40 simultaneous mixed commands (step, policy change, zone lock/unlock) all returned 200 and left a coherent state with an intact ledger.

## Does the audit catch real defects? (mutation test)

Four defects were injected into the product, the audit was run, and the code was restored (verified byte-identical):

| Injected defect | Audit result |
|---|---|
| Security no longer freezes fleet dispatch | 2 checks failed (dispatch suspended; output collapse) |
| Spice ignores the sandworm lock event | 6 checks failed (lock, zone output, causality, consumption, consistency, engine isolation) |
| Speed validation loosened | 2 checks failed (the bad body returned HTTP 500 instead of 400) |
| Invalid event payloads no longer rejected | 2 checks failed (D1, D2) |

## Honest account of the audit itself

- The first run passed 100 / 106. All six failures were wrong expectations in my script, not defects: a field-name guess; a deliberate partial-update design for water policy (merge, then validate); operator HOLD is recorded as an operator action and the `OPERATOR HOLD` badge, not a `FLEET_UNIT_HELD` event; the audit stopped the drought too early; and Spice legitimately needs a few ticks to recover after a restore. Each was investigated against the running server before the expectation was changed.
- Two checks I had written could never fail (`|| true`). They were replaced with real assertions (state revision unchanged after 23 rejected requests; locked zone output exactly 0) before the numbers above were produced.
- **No product code was changed by this audit.** No defect was found in the five engines.

## Observations (not defects)

- The HTTP API has no route to publish raw events, by design, so invalid-event rejection is verified in-process (section D) rather than over HTTP.
- `WATER_ALLOCATION_CHANGED` is emitted for every cooling-level change, including `NORMAL to NORMAL`; the event log is busier than it needs to be. Cosmetic.
- Operator HOLD does not produce a `FLEET_UNIT_HELD` event (automatic holds do); it is visible as an operator action in the ledger and as a badge.
- The stream is Server-Sent Events, not WebSocket.

## Not tested here

Heartbeat (15 s) and the stream-count cap; rate limiting (covered by the unit test, disabled for this run); persistence across a server restart; non-Chromium browsers, GPU rendering and touch input; load beyond the 40-request burst; the real weather service (see `docs/FINAL_VERIFICATION.md`).
