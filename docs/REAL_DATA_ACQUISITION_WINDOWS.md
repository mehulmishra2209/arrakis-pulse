# Real-data acquisition on Windows (PowerShell)

> **Optional tooling, not part of the simulated-data prototype.** The ARRAKIS PULSE demo runs on simulated data only. This document describes optional real-data acquisition work that is not used by the demo. No real ERA5 or Copernicus data is shipped in this repository, and the status notes below say what has and has not been verified.

Status of this workflow: **written and unit-tested offline on synthetic inputs only. It has never been run against the real Copernicus servers**, so the first run is also a test of the scripts. If a step fails, send me the printed error text (it never contains your key). Real-data validation is **not** complete until the files you produce have been uploaded, inspected and used by the engines.

Nothing in this guide asks you to paste a key into chat or into the repository.

## 0. What you will produce

| Source | Official channel | Credentials | Output file(s) |
|---|---|---|---|
| ERA5 weather (primary) | Copernicus Climate Data Store (CDS), dataset `reanalysis-era5-single-levels` | Free CDS account, personal access token in a file in **your home folder** | `datasets\era5-cds-rub-al-khali-2025-07.json` (and `-2025-01`) |
| ERA5 weather (alternative, optional) | Open-Meteo redistribution of ERA5. **Not** official CDS; the verify command labels it "THIRD-PARTY" | none | `datasets\rub-al-khali-2025-07.json` |
| Terrain | Copernicus DEM GLO-30 public bucket `copernicus-dem-30m` (Copernicus product on the AWS Open Data registry) | none | `datasets\terrain\copernicus-glo30-rub-al-khali.json` |

Region: Rub' al Khali, target point 21.0 N, 51.0 E (ERA5 grid node 21.00 N 51.00 E exists exactly); terrain window 70 x 45 km around it. Windows: 1 to 14 July 2025 and 1 to 14 January 2025 (hourly, UTC).

## 1. One-time prerequisites

1. **Node.js 22** (check: `node --version`) and **Python 3.10 or newer** (check: `py --version`).
2. **Project dependencies** (inside the project folder):
   ```powershell
   cd C:\path\to\arrakis-pulse
   npm ci
   ```
3. **CDS account and licence** (in a browser, done by you):
   1. Register or log in at https://cds.climate.copernicus.eu .
   2. Open https://cds.climate.copernicus.eu/how-to-api while logged in. Your personal access token is shown there in a two-line box (`url:` and `key:`). Do not paste it anywhere except the file in step 4.
   3. Open the dataset page https://cds.climate.copernicus.eu/datasets/reanalysis-era5-single-levels , go to the **Download** tab, scroll to **Terms of use** and accept the licence. Requests fail with a licence error until you do.
4. **Create the credentials file in your home folder (not in the project):**
   ```powershell
   New-Item -ItemType File -Path "$env:USERPROFILE\.cdsapirc" -Force | Out-Null
   notepad "$env:USERPROFILE\.cdsapirc"
   ```
   Paste exactly the two lines from the CDS page (format `url: https://cds.climate.copernicus.eu/api` then `key: <your token>`), save, close. If Notepad offers to add `.txt`, choose "All files" so the name stays `.cdsapirc`. The project `.gitignore` also blocks `.cdsapirc`, and the script refuses to run if one sits inside the project folder.
5. **Python environment for the downloader only:**
   ```powershell
   py -m venv .venv-cds
   .\.venv-cds\Scripts\Activate.ps1
   pip install -r scripts\cds\requirements.txt
   ```
   (If PowerShell blocks the activate script: `Set-ExecutionPolicy -Scope Process RemoteSigned`, then retry. It only affects this window.)
6. **Check the setup without touching the network:**
   ```powershell
   python scripts\cds\fetch_era5_cds.py --check
   ```
   Expected: `OK: configuration and dependencies look fine (no network call made)`.

## 2. Official ERA5 from the CDS

Preview the exact request first (offline):
```powershell
python scripts\cds\fetch_era5_cds.py --plan --start 2025-07-01 --end 2025-07-14
```
Then download (the CDS queues requests; it can take from seconds to many minutes):
```powershell
python scripts\cds\fetch_era5_cds.py --start 2025-07-01 --end 2025-07-14
python scripts\cds\fetch_era5_cds.py --start 2025-01-01 --end 2025-01-14
```
Convert, validate and write the project dataset files:
```powershell
npm run data:build-cds -- --raw .cache\era5-cds\era5-cds-rub-al-khali-2025-07.raw.json
npm run data:build-cds -- --raw .cache\era5-cds\era5-cds-rub-al-khali-2025-01.raw.json
npm run data:verify
```
Expected files: `.cache\era5-cds\era5-cds-rub-al-khali-2025-07.download` (the NetCDF, or a zip of NetCDFs, a few hundred kB), `...raw.json`, and `datasets\era5-cds-rub-al-khali-2025-07.json` (about 40 kB). `data:verify` should print one `OK` line per file with `[OFFICIAL Copernicus CDS]`.

What the scripts check and refuse: the download is saved unchanged and its SHA-256 recorded; units must match exactly (K, m/s, m); the nearest grid node must be within half a cell of the target; the time axis must be strictly hourly; any missing value stops the build (official data is never gap-filled); a dewpoint above temperature or large negative rain stops the build.

Conversions (documented in `scripts/lib/era5Cds.ts`): temperature K to degC; relative humidity **derived** from temperature and dewpoint (Magnus), because ERA5 does not supply it; wind speed = hypot(u, v); gust = instantaneous 10 m gust; precipitation m per hour to mm per hour.

Optional alternative (clearly third-party, same region): `npm run data:fetch`.

## 3. Copernicus DEM terrain (no credentials, minimal download)

```powershell
npm run terrain:fetch -- --plan
npm run terrain:fetch -- --ranged
npm run terrain:verify
```
`--ranged` reads only the needed window from the four 1-degree tiles using HTTP range requests, so you download roughly the window instead of four whole tiles. In that mode the manifest hashes cover the **window pixels read** (`hashScope: window-raster`), not the whole tile files; that difference is recorded in the file. If range requests fail (an error naming the bucket), use the full-tile mode instead: `npm run terrain:fetch` (downloads whole tiles into `.cache\terrain`, which is git-ignored and allows hashing the tile files themselves).

Expected file: `datasets\terrain\copernicus-glo30-rub-al-khali.json` (about 15 kB). `terrain:verify` should print one `OK` line. A `404` for a tile means that tile may be withheld from the public set; send me the message.

## 4. Package the evidence for me

```powershell
New-Item -ItemType Directory -Force upload-bundle | Out-Null
Copy-Item datasets\*.json upload-bundle\ -ErrorAction SilentlyContinue
Copy-Item datasets\terrain\*.json upload-bundle\ -ErrorAction SilentlyContinue
Copy-Item .cache\era5-cds\*.raw.json upload-bundle\ -ErrorAction SilentlyContinue
Copy-Item .cache\era5-cds\*.download upload-bundle\ -ErrorAction SilentlyContinue
npm run data:verify *> upload-bundle\data-verify.txt
npm run terrain:verify *> upload-bundle\terrain-verify.txt
Compress-Archive -Path upload-bundle\* -DestinationPath arrakis-real-data-upload.zip -Force
```
Upload `arrakis-real-data-upload.zip`. It contains no credentials: `.cdsapirc` lives in your home folder and is never copied. **Check the zip contents before uploading** (nothing named `.cdsapirc`, no key text).

I will then independently re-hash the NetCDF, recompute the conversions, check coverage, timestamps, units, ranges and missing values, and only after that connect the data to the engines.

## 5. Things I could not verify (so the first run may need a fix)

- The exact request fields accepted by the live CDS (`data_format`, `download_format`, `area`, the variable names `instantaneous_10m_wind_gust` and `total_precipitation`).
- Whether the CDS returns one NetCDF or a zip of several (the script handles both) and the exact variable and coordinate names inside (the script expects `t2m, d2m, u10, v10, i10fg, tp` and `valid_time` or `time`, and stops with a clear message otherwise).
- The licence and attribution wording (check the dataset page before publishing).
- That range requests work against the public bucket from your network.

## 6. Troubleshooting

**NetCDF backend.** The scripts read NetCDF with `h5netcdf` (pure Python wheels plus `h5py`), not `netCDF4`. On Windows machines with Application Control or similar policy, the compiled `_netCDF4` DLL can be blocked; `h5netcdf` avoids it. If `python scripts\cds\fetch_era5_cds.py --check` says `h5netcdf` is not installed, activate the virtual environment and run `pip install -r scripts\cds\requirements.txt`. Do not switch back to `netCDF4`, and do not change units or conversion logic to work around a read error.

**CDS or network errors** (printed as `download failed: ...`; the message never contains the key):
- `401` / authentication errors: the token in `%USERPROFILE%\.cdsapirc` is wrong or expired. Generate a new one on your CDS profile page and replace only the `key:` line. The file must contain exactly `url: https://cds.climate.copernicus.eu/api` and `key: <token>`.
- `403` or "required licences not accepted": accept the ERA5 terms on the dataset's Download tab while logged in, then retry.
- Timeouts, proxy or connection errors: CDS requests queue and can take minutes; retry later, and check that your network allows `cds.climate.copernicus.eu`.
- A request that is too large or outside the allowed dates: keep the window inside one calendar month and ending at least 10 days ago.
- If `--check` reports a `.cdsapirc` inside the project folder, move it to your home folder. The scripts refuse to run otherwise, so it cannot be zipped by accident.

**NetCDF errors** (`no time coordinate`, `unexpected unit`, `variables missing`): the file is not what the extractor expects. Keep the downloaded file, send the printed message, and do not edit values by hand. Failed or partial downloads must never be replaced with synthetic data labelled as real.

**Terrain errors:** a `404` for one tile means it may be withheld from the public set. A range-request or bucket error: use full-tile mode (`npm run terrain:fetch`). Check disk space for `.cache\terrain` in that mode.

## 7. What the verification files mean

- **Raw JSON** (`.cache\era5-cds\*.raw.json`): values exactly as in the downloaded NetCDF, in the file's own units, plus the SHA-256 of that NetCDF and the request used.
- **Dataset JSON** (`datasets\*.json`): converted values, a content hash over the series, and provenance (`kind: observation`, `sourceKind: reanalysis`, official CDS source URL). Synthetic test data is `kind: fixture` and can never be written here.
- **Terrain manifest** (`datasets\terrain\*.json`): tile list with SHA-256 and `hashScope` (`tile-file` or `window-raster`), grid, datum and nodata share.
- `npm run data:verify` and `npm run terrain:verify` re-check hashes, ranges and provenance and print PENDING when no files exist.
