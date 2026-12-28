# Real dataset catalog

> **Optional tooling, not part of the simulated-data prototype.** The ARRAKIS PULSE demo runs on simulated data only. This document describes optional real-data acquisition work that is not used by the demo. No real ERA5 or Copernicus data is shipped in this repository, and the status notes below say what has and has not been verified.

## Status: real data has NOT been downloaded or verified yet
The build sandbox cannot reach the provider. `datasets/` is empty. The only data exercised in tests is a labelled **synthetic fixture** (`tests/fixtures/environment/synthetic-fixture-7d.json`, formula-generated, "NOT REAL OBSERVATIONS"). Run `npm run data:fetch` on a machine with internet, then `npm run data:verify`.

## Source
Open-Meteo Historical Weather API (`archive-api.open-meteo.com/v1/archive`), `models=era5`.
- Underlying: ERA5 reanalysis (about 0.25°, roughly 25 km grid). This is a **model reanalysis, not a station measurement**; the UI says so via `sourceKind`.
- Licence: CC BY 4.0, attribution "Weather data by Open-Meteo.com" (link shown in the UI). Free use is for non-commercial purposes within the provider's call limits; no API key. Confirm the current terms yourself before relying on this.
- Not verified here: that the archive host accepts `models=era5` exactly as written and returns the unit strings the script expects. The script checks units and aborts on a mismatch.

## Windows fetched by default
| id | Period | Point |
|---|---|---|
| rub-al-khali-2025-07 | 2025-07-01 to 2025-07-14 | 21.0 N, 51.0 E |
| rub-al-khali-2025-01 | 2025-01-01 to 2025-01-14 | 21.0 N, 51.0 E |

## Fields and units
Hourly UTC. temperature °C, relative humidity %, wind and gusts km/h, precipitation mm. Derived in-project: VPD (kPa), absolute humidity (g/m³). The script cross-checks the project's VPD against the provider's `vapour_pressure_deficit` and reports the difference.

## Integrity
Each file carries a manifest (source, URL, licence, retrieval date, units, sample count, gap count) and a sha256 over its series. Files that fail validation are listed as rejected in the UI and never loaded. No credentials are used or stored.

## Scientific limits
Reanalysis smooths extremes (gusts, rainfall peaks); 25 km cells do not capture local dune microclimate; two-week windows are not a climatology; the water-model calibration constants are assumptions.

## Update (Phase 3)
- **Provenance class:** ERA5 values are labelled **REANALYSIS**. OBSERVED is reserved for station or satellite data.
- **Wind variables:** `windKmh` (10 m wind speed) and `gustKmh` (10 m gusts) are now used by the Hazard engine, as are temperature and humidity. They were context-only before.
- **Retrieval dates, hashes and measured differences** are still unknown: no real file exists yet. They are recorded by `npm run data:fetch` and shown in the UI, never typed in by hand.
- Synthetic fixtures: `synthetic-fixture-7d` (diurnal pattern) and `synthetic-fixture-gale-3d` (scripted dust gale, hours 30–35: 56 km/h wind, 88 km/h gusts, 8 % RH). Both are labelled NOT REAL OBSERVATIONS.

## Terrain (Pathfinding, Phase 3)
- **Status: no real terrain has been downloaded or verified.** The sandbox cannot reach the Copernicus/AWS hosts. `npm run terrain:fetch` must be run on a machine with internet access; `npm run terrain:verify` prints PENDING until a file exists.
- **Source:** Copernicus DEM GLO-30 (surface model, 30 m, EGM2008 metres, EPSG:4326), four tiles N20/N21 x E050/E051 for the 70 x 45 km window centred on 21.0 N, 51.0 E. SRTM is a report-only cross-check. ESA WorldCover is not used.
- **Derived layers (per 2.5 km cell):** mean elevation, P90 Horn slope, relief (P95 minus P5). All three are labelled **DERIVED**; fixtures are SIMULATED.
- **Integrity:** per-tile sha256 and per-layer sha256 are recorded by the script; the server re-validates every file at start-up (CRS, datum, units, coverage, nodata at most 5 %).
- **Unverified:** tile naming pattern, public availability of each tile, and the licence/attribution wording. Re-check before publishing.
- Synthetic fixture: `synthetic-fixture-ridge` (a formula-built ridge with a pass), titled SYNTHETIC TEST FIXTURE, not an elevation model of any place.
- Details: `PATHFINDING_INTEGRATION.md`.

## Official CDS acquisition (added in the real-data tooling phase)

ERA5 hourly single-level reanalysis can now be retrieved from the official Copernicus Climate Data Store with `scripts/cds/fetch_era5_cds.py` and converted with `npm run data:build-cds`. Resulting datasets carry `kind: observation`, `sourceKind: reanalysis` and the CDS source URL; `data:verify` labels the channel "OFFICIAL Copernicus CDS". Open-Meteo files remain possible and are labelled "THIRD-PARTY redistribution". Copernicus DEM GLO-30 can be read with `npm run terrain:fetch -- --ranged`. **Status: no real file has been fetched or verified yet.** See `docs/REAL_DATA_ACQUISITION_WINDOWS.md`.
