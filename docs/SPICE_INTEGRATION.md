# Spice economy: audit, labels, limits and verification

The Spice engine (`shared/engine/engines/spiceEngine.ts`, `spiceOptimizer.ts`, `src/modules/Spice.tsx`) existed before this phase. This
phase audited it, labelled its numbers, added missing tests and runtime checks, and documented its limits. **Default SIMULATED behaviour
is unchanged** (golden hashes `7f35bdf3…adf3c` and `876a246d…6481`).

## Provenance
Everything in the spice economy is **SIMULATED**: the zones, richness, yield, crawlers, price (Sol/kg), revenue and depot reserve are
fictional. The Spice panel now shows a `SIMULATED` chip on live output, depot reserve, market price and revenue. The 12-cycle yield
forecast carries a `PREDICTED` chip and the text: *"Unvalidated simulation forecast: a model projection over simulated inputs, not an
accuracy-validated prediction. It has not been tested against held-out data and carries no accuracy claim."*

## Requirement map (audit result)
| Requirement | Status | Where |
|---|---|---|
| Production and extraction | Implemented | `computeProduction`, `spiceTick`; six attributed limiters |
| Stock and depletion | **Partial, see limitations** | field buffers (cap 1200 kg/zone) drain on pickup |
| Allocation and rebalancing | Implemented | optimiser, `applyRebalance`, autopilot (min 8 ticks, gain >= 6 %) |
| Zone-level state | Implemented | status, stock, live yield, efficiency, limiters |
| Fleet interaction | Implemented | `FLEET_ARRIVED_AT_ZONE` drains stock, `FLEET_DELIVERED` settles |
| Water dependencies | Implemented | throttle multiplies output; crawler duty; forecast water factor |
| Typed events and validation | Implemented | six `SPICE_*` events with zod schemas; strict API schemas |
| Server-authoritative | Implemented | ownership-checked `commit`; mutating routes are 401-gated |
| Sequencing and causality | Implemented | FIFO bus, parent-before-child |
| Dashboard UI and provenance | Implemented (labels added this phase) | `Spice.tsx` |

## Known limitations (read these)
1. **Depot reserve and zone deposits are not finite consumable resources.** Field-buffer stock depletes through collection (a hauler
   pickup removes it). The depot reserve (`spiceReserveKg`) only ever grows (nothing consumes or exports it) and a zone's `richness`
   never falls, so a deposit never runs out. The market price still responds to the reserve. This is a deliberate scope decision for
   this release (no new economy state fields).
2. **`zone.extractedTotalKg` is gross generated output, not physically extracted or stored spice.** The field buffer is clamped at
   1200 kg but the counter still adds the output that did not fit. Stored, loaded and delivered kilograms are conserved exactly; only
   this cumulative counter is high (76.3 kg in the 400-tick security-hold regression run). **Consumers:** the UI does not display it;
   it is exposed only in the `/api/state` JSON, in `scripts/spice-runtime-check.mjs` and in tests. The field's type comment now says
   "gross generated output" and points here. Use `stockKg`, hauler `cargoKg` and `economy.deliveredKgTotal` for physical quantities.
   `tests/spice-conservation.test.ts` keeps an exact regression test that pins the discrepancy to the computed overflow.
3. The yield forecast is a deterministic model over simulated inputs. It has not been validated against held-out data and makes no
   accuracy claim.
4. The 540..980 Sol/kg price clamp is not reachable with the model's input ranges (price stays within about 582..794); it is a safety net.

## Tests added
- `tests/spice-conservation.test.ts`: per-tick mass conservation (extracted = stock + loaded cargo + delivered) over 400 ticks with
  auto-dispatch, hazard locks, recall and storm scenarios, relief off and relief on, plus a security hold run.
- `tests/spice-engine.test.ts`: limiters (hazard, fault, water), autopilot discipline, recall and lock handling, rebalance rules, price.
- A frontend test for the provenance chips and the forecast disclaimer.
- `scripts/spice-runtime-check.mjs` (`npm run check:spice`): real server; rebalance, autopilot and recall; 401 and 400 handling.
- `scripts/mutation-spice.py` (`npm run mutation:spice`): 32 mutants.

## Future improvement (needs a separately approved baseline change)
Count only what fits in the buffer: `extractedTotalKg += min(gained, cap - stockKg)` in `spiceTick`. Applying it changes the golden
`stateSha256` from `7f35bdf3…adf3c` to `1f04bba248a83ed2702977c0ce36a99fcb2fb17d2a65a9944af33efdf6b2079c` (`eventsSha256` unchanged,
verified on this branch and reverted). It was deliberately **not** applied: the golden hashes are frozen until you approve a baseline
change. The accompanying change would be to rename the field or keep it and update the regression test to require zero discrepancy.
