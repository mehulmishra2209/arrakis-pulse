# Hazard engine: real-weather integration (Phase 3)

Status: implemented and verified against the **synthetic fixtures only**. No real dataset has been fetched in the build environment (see `REAL_DATASET_CATALOG.md`).

## What real weather does, and what it never does
| Real input (hourly, interpolated to the 15-minute tick) | Effect in the Hazard engine |
|---|---|
| Sustained wind (km/h) | Adds 0–10 RMS of noise to every seismic sensor (linear between 15 and 60 km/h). |
| Wind gusts (km/h) | At 45 km/h or more, sensors 0, 3, 6… are flagged `INTERFERENCE` (the pattern the storm scenario already uses). With humidity, also drives the dust index. |
| Relative humidity (%) | Gates the dust index: dry air (15 % or less) allows full dust lifting, 50 % or more allows none. |
| Air temperature (°C) | Heat-stress index only (0 at 35 °C, 1 at 50 °C). No effect on sensors or worms. |

**Never affected by real data:** worm positions, speed, agitation, targets, exposure bands, hazard locks, the 30-minute risk timeline. Sandworms are fictional and are labelled SIMULATED in every mode, including the default. The threat index is simulated, but it *does* include the wind-noise term (at most about 6 points, 0.34 + 0.22 times 10 RMS), so strong wind can nudge it.

No forecast is made or claimed. The 30-minute risk timeline is the original simulated drift curve; a test pins its formula so weather cannot enter it.

## Outputs
- `hazard.atmosphere` (only while a dataset is active): `level` (NORMAL, ELEVATED, HIGH, SEVERE from the worse of dust and heat; thresholds 0.25, 0.5, 0.75; 0.03 hysteresis on the way down), `dustPotential`, `heatStress`, `windNoiseRms`, `sensorInterference`, `datasetTime`.
- Event `HAZARD_ATMOSPHERE_CHANGED`, one per band change, never in SIMULATED mode.
- Dashboard: Sandworm page, "Real-weather inputs" panel (dataset label, atmosphere badge, every input and index with its provenance chip, provenance of each hazard output, attribution).

## Provenance rules
| Class | Meaning here |
|---|---|
| REANALYSIS | Raw values from a reanalysis such as ERA5. Real-world data, **not** an instrument measurement at the site. |
| OBSERVED | Reserved for station or satellite measurements. Nothing in the project fetches such data yet. |
| DERIVED | An index calculated only from unaltered real values (dust, heat, wind noise, VPD…). |
| SIMULATED | Fixture data, any value changed by a what-if, any index calculated from such a value, and every worm, sensor, threat and exposure output. |
| PREDICTED | Only the Water pilot's persistence forecast. Nothing in Hazard is PREDICTED. |

**Change to the Water pilot (labels only):** reanalysis raw values were OBSERVED, now REANALYSIS. Derived values computed from a what-if input were DERIVED, now SIMULATED. Water numbers and behaviour are unchanged.

## Assumptions (modelling choices, not measurements)
Wind noise ramp 15–60 km/h and maximum 10 RMS; interference gust threshold 45 km/h (equal to the live-weather storm threshold, enforced by a test); dust gust ramp 25–70 km/h and dryness ramp 50→15 % RH; heat ramp 35–50 °C; atmosphere band edges. The dust and heat figures are indices, not a visibility forecast or a physiological standard. All constants are in `shared/engine/environment.ts`.

## Operator what-if
HYBRID gained an optional `windScale` (0–3, clamped, omitted when 1). REPLAY ignores it, so recorded data is never silently altered.

## Dependencies on the Water pilot
Shared: dataset loader and validation, sampling and interpolation, perturbation, `ENVIRONMENT_UPDATED`, mode API and dialog, restore and mutual-exclusion rules. The Hazard engine reads `state.environment.hazardForcing` only. Water does not read hazard data.

## Verification record
See `docs/evidence/hybrid/`: `hazard-mutation.log` (12 of 12 injected defects caught), `hazard-runtime.log` (22 checks against the real server), `golden-from-baseline-commit.json` (SIMULATED fingerprint regenerated from the baseline commit, byte-identical), `worm-divergence-288ticks.json`, and the two panel screenshots.

## Known limitations and risks
1. Real data is untested. Only synthetic fixtures were run; the first real fetch may expose unit or range surprises (the loader rejects rather than guesses).
2. ERA5 gusts at about 25 km resolution are smoother than point gusts, so interference and dust will be underestimated in real replays.
3. Wind noise is a simplification. Real seismic wind noise depends on terrain, sensor burial and frequency band.
4. The threat index moves by up to about 6 points under strong wind, which can cross a level band and fire `HAZARD_THREAT_LEVEL_CHANGED`. In a 288-tick gale replay, harvesters, worms and zone exposure never diverged from the simulated twin, but that is one scenario, not a proof for all.
5. On a phone the provenance tables scroll sideways; the Provenance and Basis columns need a swipe.
6. Safari and Firefox are untested; phone checks are Chromium emulation.
