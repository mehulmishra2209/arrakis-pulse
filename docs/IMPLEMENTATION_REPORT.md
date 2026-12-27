# ARRAKIS PULSE — Implementation Report

Track 2 prototype: *Arrakis Pulse – The Spice & Sand Protocol*. A server-authoritative, five-engine simulation with an
operator HUD. This report summarises what was built and where; evidence is in `FINAL_VERIFICATION.md`,
`ENGINE_AUDIT.md` and `ENGINE_INTEGRATION_REPORT.md`.

## Pillars → implementation

| Pillar | Where | Notes |
|---|---|---|
| Predictive analytics | `shared/engine/engines/spiceEngine.ts`, `sandwormModel.ts`, `waterModel.ts` | 12-cycle yield forecast with confidence band; breach probability and threat index; water days-remaining |
| Resource optimisation | `spiceOptimizer.ts`, `waterEngine.ts` | constrained crawler allocation with previewed optimum; NORMAL/CONSERVE/EMERGENCY cooling allocation |
| Intelligent pathfinding | `pathfinder.ts`, `fleetEngine.ts` | risk-weighted A\* (Dijkstra/shortest baselines), live worm-risk field, automatic replanning, hold/resume/abort/damage |
| Data security & integrity | `securityLedger.ts`, `crypto.ts`, `securityEngine.ts`, `server/auth.ts` | SHA-256 chain + server-only HMAC + head anchor; tamper → dispatch freeze + settlement hold; roles viewer < operator < admin |
| Interactive simulation | `simulation.ts`, `server/runtime.ts`, `src/` | server clock (1×/2×/4×), scenarios, operator controls, SSE state stream, cinematic HUD |

## Architecture in one paragraph

One authoritative `SimulationState` lives on the server. Five engines (Spice, Sandworm/Hazard, Water, Pathfinding/Fleet,
Security) write only the slices they own (`ctx.commit` throws otherwise) and interact exclusively through 40 typed bus events
(FIFO, payload-validated, loop-guarded). Per tick: hazard → water → spice → fleet → security → dashboard, draining the bus after each
stage. The browser holds no simulation logic and no secrets; it renders streamed snapshots (revision-ordered) and sends
role-checked commands. Details and the measured cause→effect chains: `ENGINE_AUDIT.md`.

## Access control

Static Bearer keys map to roles, compared in constant time. Viewing is public by default; every mutating route requires
operator, red-team injection requires admin. Development generates keys into `data/.dev-secrets.json` (mode 0600) and
`npm run keys` prints them; production refuses to start without `ARRAKIS_LEDGER_SECRET`, `ARRAKIS_OPERATOR_TOKEN` and
`ARRAKIS_ADMIN_TOKEN`; `.env` is loaded automatically (real environment wins). No credentials are hard-coded. The Access dialog
verifies a key with the server before keeping it and reports a wrong key instead of silently falling back to read-only.

## Cinematic layer (UI only; no effect on simulation)

Three procedural environments (Desert, Mountain, Galaxy) driven by simulation time and state, scene dock with Auto/manual
selection, three effect levels (Full/Lite/Off) with an automatic frame-time guard, an intro sequence built from live server
state, dark-veil scene transitions, and a Grand Command overview of all five engines with an interactive tactical map. Scenes use
compositor-only layers, a one-time baked nebula canvas, and stepped timing for slow drifts so the software-rendered worst case
stays at ≈11–15 % CPU in Full.

## Repository map

```
server/            Express API, auth, config (.env loader, dev keys), persistence, runtime clock
shared/engine/     pure TypeScript engines, bus, models, ledger (no I/O)
src/               React HUD: modules, environments, scene dock, intro, store, API client
tests/             169 unit/integration/API/UI tests
e2e/               real-browser suites: controls, map-security, workflows, cinematic, contrast, perf, shots
scripts/           bundle secret scan, engine verification, audit trace, dev key printer
docs/              this report, FINAL_VERIFICATION, ENGINE_AUDIT, ENGINE_INTEGRATION_REPORT, ENGINE_TRACE, screenshots/
```

## Known limitations

See "Limitations" in `README.md` and §5–6 of `FINAL_VERIFICATION.md`: single-process in-memory authority, static tokens and no TLS,
stylised (not calibrated) physics, Chromium-only browser testing, paused-simulation performance matrix.
