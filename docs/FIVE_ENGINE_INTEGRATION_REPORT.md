# Five-engine integration report

Branch `feat/final-integration`, built on `24536b2` (security phase). Scope: independent and collective verification of the five engines
(Spice, Sandworm/Hazard, Water, Pathfinding/Fleet, Security), a traceability matrix, cross-engine tests, and a full re-run of every suite.

## 1. What changed in this phase

**No engine, server or client source file changed.** `git diff 24536b2 -- shared server src` is empty, and `tests/golden/` is untouched.
This phase added verification only:

| File | Purpose |
|---|---|
| `tests/cross-engine.test.ts` (43 tests) | independence, observed communication edges, per-tick consistency invariants, failure, recovery, provenance, traceability |
| `scripts/integration-runtime-check.mjs` (`npm run check:integration`, 22 checks) | one incident driven through the real server over HTTP, with permission boundaries |
| `scripts/mutation-integration.py` (`npm run mutation:integration`, 21 mutants) | cuts each cross-engine wire / breaks shared guards, requires a test to fail |
| `docs/TRACEABILITY_MATRIX.md` | requirement to code to evidence, with Implemented / Partial / Missing / Planned |
| `package.json` | two script entries |

## 2. Baseline and security preservation (requirements 1, 2, 3, 7)

| Item | Result |
|---|---|
| Golden `stateSha256` | `7f35bdf3b41eb26f096af7d1822132a4a0ddcc999c119e6ffff64c86ab3adf3c` (unchanged) |
| Golden `eventsSha256` | `876a246df5a8566cba5062bd6bfacfb2566b1c9101d338a88e3cf4666fbc6481` (unchanged) |
| `tests/golden/*` | no diff against `24536b2` |
| Frozen baseline ZIP SHA-256 | `ae2cd2cac0bd74dbb730c8f8fefba2d636b74a040c15fe3808165e8a7a4fbd70` (unchanged, re-hashed after all suites) |
| Previous delivered ZIP (`…isolated.zip`) | `ee2096c4…d1e6fc` (unchanged) |
| Security controls from `24536b2` | untouched (no diff in `server/`); `check:security` 24/24, `mutation:security` 42/42 |
| Admin/operator boundary | `check:integration` asserts operator gets 403 on reset, tamper injection and restore; admin succeeds; anonymous viewer reads but gets 401 on writes |
| Frozen artifacts | not modified. No approval was needed, so none was requested |

## 3. Results (everything below was executed in this session)

| Suite | Result |
|---|---|
| `tsc --noEmit` | clean |
| Full vitest | **23 files, 568 tests passed** (up from 525; +43 cross-engine) |
| `npm run golden` | hashes above |
| `npm run verify` (typecheck, tests, build, bundle secret scan) | pass; no signing material in the client bundle |
| `verify:engines` | 32/32 |
| `audit:runtime` | 109/109 |
| `check:sse`, `check:headers` | pass (stalled viewers dropped, growth 26 MB under a 60 MB budget; 100 KB header refused) |
| `check:hybrid`, `check:hazard`, `check:terrain`, `check:spice` | 18, 22, 26, 29 checks passed |
| `check:security` | 24/24 |
| `check:integration` (new) | 22/22 |
| Browser e2e (`e2e/run.mjs`, all suites) | 243 PASS, 0 FAIL |
| `e2e:cinematic` | all jobs passed (worst contrast 5.74:1 against the 4.5 requirement) |
| `e2e:perf` | all jobs passed; median frame 16.7 ms, p95 16.7 to 16.8 ms in every scene/effect mode; heap about 3.3 MB |
| `mutation:integration` | 21/21 caught |
| `mutation:security` | 42/42 caught |
| `mutation:spice` | 32/32 caught (one equivalent mutant, the unreachable price clamp, is excluded as documented) |
| `mutation:isolation` | 31/31 caught |
| `npm audit --omit=dev` | 0 vulnerabilities |
| `data:verify`, `terrain:verify` | **PENDING** (see section 6) |

Overhead with all five engines plus the relief-blind reference world (`measure:isolation`, fixture, 600 ticks): tick p50 1.03 ms to 2.49 ms,
p99 4.45 ms to 7.69 ms, CPU +116.8 %, wall +118.1 %, heap +1.3 MB. This is the documented cost of keeping hazard relief-independent; SIMULATED mode pays none of it.

## 4. What the new tests establish

1. **Independence.** Each engine's tick stage, run alone with no event delivery, changes only the state slices it owns (five tests). All five can run with the other four's subscribers removed without throwing.
2. **Communication.** In a six-scenario run with a tamper/restore, a thumper and a rebalance, 14 required engine-to-engine edges each carried traffic. Security reaches the physical engines only through tamper, restore and anomaly events. No event was rejected or dropped by the loop guard. Events form a causal forest (parent exists, precedes child, depth = parent + 1). The only events consumed by nobody are four announcements: `CLOCK_TICK`, `SECURITY_RECORDED`, `HAZARD_DECOY_CHANGED`, `WATER_DEMAND_CHANGED`; no CRITICAL event is orphaned.
3. **Consistency, checked after every tick of that run:** reserves within capacity and reservoirs summing to the total; stock within the buffer cap; locked zones with no harvesting crawlers; no hauler en route to a locked zone; ledger length, audit total, anchor and indices consistent; security freeze flag equals broken-chain state; revenue hold equals broken-chain state; risk field finite; five engine health entries. Every settled delivery has exactly one ledger trade, and ledger kilograms reconcile with the economy total.
4. **Failure.** A throwing handler in one engine does not stop the others, is counted, and leaves the ledger intact. A compound failure (drought, worm incursion, siphon, tamper) freezes dispatch and raises CRITICAL alerts, then recovers fully after restore and a return to nominal. Commands for unknown units/zones change nothing.
5. **Recovery.** A restart in the middle of an incident evolves to the same zones, water and ledger head as an uninterrupted run. A restart while tampered keeps the freeze and escrow, and refuses restore when no verified snapshot survives (the persisted snapshot path is covered in `security-persistence.test`). Reset returns every slice to the seed.
6. **Provenance.** With a synthetic fixture no entry is OBSERVED, REANALYSIS or DERIVED (forecasts are PREDICTED). With real-shaped test doubles, derived fields carry a different class while fictional machinery (worms, fleet, risk, ledger) stays SIMULATED. Default mode has no dataset keys and reproduces the golden. Switching back removes every dataset key. Relief never alters sandworm, hazard or risk slices, compared tick by tick over 120 ticks.
7. **Traceability.** Every non-seed ledger block cites a real event; a delivery traces ledger block to `SPICE_DELIVERY_SETTLED` (spice) to `FLEET_DELIVERED` (pathfinding), consumed by spice and water. Operator and admin actions each leave an event and a signed block.

## 5. Findings during verification

* **A test gap, found by mutation:** cutting the `ENVIRONMENT_UPDATED` wire into Water survived. A test now asserts the water allocation is recomputed immediately on an environment mode change; the mutant is caught.
* **Two assumptions of mine were wrong and were corrected against measured behaviour, not by weakening a check:** the dashboard does not consume every event type (it raises alerts for specific ones), and event cascades are rooted at the engine that published them, not at the clock tick.
* **A minor design observation (not a defect):** `WATER_DEMAND_CHANGED` and `HAZARD_DECOY_CHANGED` have no subscriber; they are informational entries in the event feed.
* No defect in the engines or server was found by the new tests.

## 6. Remaining limitations (honest list)

1. **Real data has not been fetched or verified.** The sandbox cannot reach the ERA5 or Copernicus hosts. All hybrid tests use a labelled synthetic fixture or an in-memory test double shaped like real data. `data:verify` and `terrain:verify` report PENDING. You must run `npm run data:fetch`, `data:verify`, `terrain:fetch`, `terrain:verify` locally before any real-data claim.
2. **Replay protection does not exist.** An identical captured request is accepted again (demonstrated by test).
3. **Rollback protection is partial.** Replacing the state file alone is detected; restoring the whole data directory to an older moment is not (pinned by a test).
4. **Identity is the role only; HMAC gives integrity, not non-repudiation.** Plain HTTP: TLS must be terminated in front.
5. **No linter is configured**; strict type-checking is the only static gate.
6. **`HAZARD_ZONE_EXPOSURE_CHANGED` (severity CRITICAL) does not itself raise a dashboard alert**; the resulting hazard lock does.
7. **Resource optimisation to water is demand-side only** (crawler count changes cooling demand); there is no water-aware optimiser loop.
8. **Spice model limits** (docs/SPICE_INTEGRATION.md): depot reserve and zone richness are not finite resources; `extractedTotalKg` is gross generated output (fix deferred, needs an approved golden change); the yield forecast is PREDICTED and unvalidated; no predictive accuracy is claimed anywhere.
9. **Relief mode roughly doubles per-tick cost** (section 3).
10. **Tablet layouts (768 to 1024 portrait) were not run in a browser**; 960×540, laptop, desktop and three phone widths were. Accessibility is partial (contrast and ARIA roles checked; no screen-reader or full WCAG audit).
11. **The simulation is fictional.** Nothing here is suitable for real financial or safety-critical records.

## 7. Not done, by instruction

The final submission ZIP has **not** been produced. No frozen artifact or golden value was modified.
