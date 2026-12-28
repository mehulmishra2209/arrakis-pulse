# Hybrid real + simulated data: architecture (Water pilot)

> **Optional tooling, not part of the simulated-data prototype.** The ARRAKIS PULSE demo runs on simulated data only. This document describes optional real-data acquisition work that is not used by the demo. No real ERA5 or Copernicus data is shipped in this repository, and the status notes below say what has and has not been verified.

Status: Phase 0 audit approved on 2026-12-17. **Only the Water engine is integrated.** Hazard, Pathfinding, Spice and Security are not yet.

## Decisions taken (from the approval)
- Geographic reference: Rub' al Khali (21.0 N, 51.0 E, a real place). Fictional Arrakis locations stay fictional; real weather is applied to the model, never to named Arrakis sites as if measured there.
- Hardening came first (see `HARDENING_REPORT.md`).
- Water is the pilot; the validated design is then extended engine by engine.

## Correction to the Phase 0 text
`SCHEMA_VERSION` stays **3**. The new `environment` field is optional and additive, so older saved files load unchanged. (Phase 0 suggested 4.)

## Modes
| Mode | Behaviour |
|---|---|
| SIMULATED (default) | The `environment` key is absent from state. Output is byte-identical to the frozen baseline. |
| REPLAY | A stored, validated real window drives the Water engine. Operator what-ifs are ignored. |
| HYBRID | Same window plus a bounded operator perturbation (temp offset ±15 °C, humidity ×0.2–2, precipitation ×0–10). |

## Provenance classes (always shown with symbol and word)
OBSERVED (read from a dataset; reanalysis is OBSERVED but always names its `sourceKind`, never called a station measurement), DERIVED (documented transform), SIMULATED (generated, or an observed value altered by a what-if; the original stays visible), PREDICTED (forecast; persistence only, no look-ahead).
A fixture can never display OBSERVED or DERIVED.

## Data flow
dataset file → `server/datasets.ts` validation (strict zod; hourly grid; ranges; gaps ≤3 h interpolated and counted; sha256 of the series; https-only source URL; ≤2 MB) → Simulation-held map → `advanceEnvironment()` each tick (position = start + 0.25 h per tick, linear interpolation, precipitation as a step, wraps) → `state.environment` (orchestrator-owned slice) → `ENVIRONMENT_UPDATED` event (mode change and once per dataset hour) → Water engine multiplies vaporator output and evaporation inside `if (weather)` guards and adds rain inflow.

Physics (all in `shared/engine/environment.ts`, pure): FAO-56 saturation vapour pressure, VPD, absolute humidity; vaporator factor = AH/AH_ref (0.1–2); evaporation factor = VPD/VPD_ref (0.25–4); reference point 30 °C / 25 % RH; rain = precipitation mm/h × 2000 m² × 0.8. Those reference and catchment constants are modelling assumptions, not measurements.

## Safety properties
- Datasets are not stored in state; only the manifest subset and cursor. On restore, a missing dataset or a different sha256 drops the run back to SIMULATED with a `dataset-unavailable` event.
- Live weather and stored datasets are mutually exclusive (409 `ENVIRONMENT_CONFLICT` both ways).
- `POST /api/environment` needs operator; `GET` is viewer. Strict schema; unknown datasets or out-of-range start times are rejected before any ledger action.
- Existing engine ownership rules, event bus and API contracts are unchanged; two engine files changed by about 36 lines in total, both inert when no environment is set.

## Remaining engines (not done)
Hazard (continuous wind and dust intensity), Pathfinding (terrain), Spice (heat derating), Security (seal dataset provenance into the ledger). Each needs its own golden, mutation and runtime evidence.

## Phase 3 update: Hazard engine integrated
Hazard now consumes wind, gust, humidity and temperature from the same pipeline; see `HAZARD_INTEGRATION.md`. Two label corrections to the Water pilot: reanalysis raw values are REANALYSIS (was OBSERVED), and values derived from a what-if input are SIMULATED (was DERIVED). Pathfinding, Spice and Security are not integrated.

## Phase 3 update: Pathfinding engine integrated
Pathfinding consumes a stored terrain window through a new orchestrator-owned `geo` slice and a `TERRAIN_SOURCE_CHANGED` event; relief only raises the movement and water cost of a step. It never feeds worm risk, hold thresholds or terrain classes by any code path. The indirect coupling through simulated vehicle and harvester noise is closed by a relief-blind reference world that computes Hazard while relief is on and is mirrored into the main world (end-of-tick equality with a SIMULATED run; see `PATHFINDING_INTEGRATION.md`). Spice and Security are not integrated.
