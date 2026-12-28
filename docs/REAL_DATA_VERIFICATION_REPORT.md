# Real-data acquisition: verification report

> **Optional tooling, not part of the simulated-data prototype.** The ARRAKIS PULSE demo runs on simulated data only. This document describes optional real-data acquisition work that is not used by the demo. No real ERA5 or Copernicus data is shipped in this repository, and the status notes below say what has and has not been verified.

## Status
- **IMPLEMENTED:** official CDS ERA5 downloader and extractor (`h5netcdf` backend), TypeScript converter and builder, ranged Copernicus DEM read, provenance labelling in `data:verify`, Windows guide, offline tests.
- **PENDING:** live provider retrieval and independent verification. No real ERA5 or Copernicus file has been downloaded, validated or used by the engines. The author's Windows run reached configuration check and plan generation only; live acquisition is not verified.
- **FUTURE:** simulated-versus-real comparison, wider geographic validation.

## Checks executed (this build)
| Check | Result |
|---|---|
| `npm run verify` (typecheck, tests, build, bundle secret scan) | passed |
| `npx vitest run` | 26 files, 589 tests passed (includes `era5-cds.test` and `terrain-ranged.test`) |
| `python scripts/cds/selftest_extract.py` with `h5netcdf` 1.9.0 | all PASS: expver False and True, 48 hourly samples, variables, no nulls, wrong unit (`mm`) rejected |
| `npm run golden` | stateSha256 `7f35bdf3...adf3c` and eventsSha256 `876a246d...6481` identical to the stored values |
| `verify:engines`, `audit:runtime` | 32/32, 109/109 |
| `check:hybrid`, `hazard`, `terrain`, `spice`, `security`, `integration` | 18, 22, 26, 29, 24, 22 passed |
| `npm run e2e` | all browser suites passed (page audit 114/114) |
| `data:verify`, `terrain:verify` | PENDING (no real files) |

The self-test uses a synthetic NetCDF whose layout is an assumption about CDS files, not real CDS output. Not run: mutation suites (no engine code changed), live CDS and DEM downloads.

## Known limitations
- Live CDS request fields, variable names inside real files, range-request support and licence wording are unverified.
- The three `h5netcdf` edits in `scripts/cds/` in this ZIP were reimplemented from the author's description and tested here; the author's own tested Windows copies take precedence.
- No replay protection, partial rollback protection, no in-app TLS (unchanged).
- Sandworm, fleet and spice economy stay SIMULATED.

## Changed files in this phase
`README.md`, `docs/REAL_DATA_ACQUISITION_WINDOWS.md`, `docs/TRACEABILITY_MATRIX.md`, `docs/REAL_DATASET_CATALOG.md`, `docs/REAL_DATA_VERIFICATION_REPORT.md` (new), `scripts/cds/requirements.txt`, `scripts/cds/fetch_era5_cds.py`, `scripts/cds/selftest_extract.py`. Earlier on this branch: the acquisition scripts, `scripts/lib/era5Cds.ts`, `scripts/lib/geotiffTiles.ts`, `scripts/build-era5-cds.ts`, `scripts/fetch-datasets.ts`, `scripts/fetch-terrain.ts`, `server/terrainDatasets.ts`, two test files, `.gitignore`, `package.json`.
