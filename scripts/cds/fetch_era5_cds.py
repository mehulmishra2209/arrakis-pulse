#!/usr/bin/env python3
"""
Official ERA5 acquisition from the Copernicus Climate Data Store (CDS) for ARRAKIS PULSE.

  python scripts/cds/fetch_era5_cds.py --check                      # offline: config + dependency check, downloads nothing
  python scripts/cds/fetch_era5_cds.py --plan --start 2025-07-01 --end 2025-07-14     # offline: print the exact request
  python scripts/cds/fetch_era5_cds.py --start 2025-07-01 --end 2025-07-14             # download + extract (needs your CDS account)

What it does
  1. Sends ONE small request to dataset "reanalysis-era5-single-levels" (area: a 3x3-node box around the target
     grid node, so the download is a few hundred kB). Variables: 2m temperature, 2m dewpoint temperature,
     10m u/v wind, instantaneous 10m wind gust, total precipitation. Hourly, UTC.
  2. Saves the downloaded file unchanged under .cache/era5-cds/ and records its SHA-256.
  3. Extracts the single nearest grid node into a plain "raw" JSON file (values in the file's own units, no
     conversion). `npm run data:build-cds` converts that to the project's dataset format and validates it.

Credentials
  Needs the CDS API client configuration (url + personal access token) in %USERPROFILE%\\.cdsapirc (Windows) or
  ~/.cdsapirc, OR the environment variables CDSAPI_URL and CDSAPI_KEY. This script never reads the key itself,
  never prints it, never writes it anywhere, and REFUSES to run if a .cdsapirc exists inside the project folder.
  You must also accept the ERA5 licence once on the dataset page while logged in.

Honesty
  Nothing here fabricates data. If the download fails, the script stops with the reason and writes nothing.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import math
import os
import sys
import zipfile
from importlib import metadata
from pathlib import Path

DATASET = "reanalysis-era5-single-levels"
# request variable name -> (expected short name in the file, expected units)
VARIABLES = {
    "2m_temperature": ("t2m", "K"),
    "2m_dewpoint_temperature": ("d2m", "K"),
    "10m_u_component_of_wind": ("u10", "m s**-1"),
    "10m_v_component_of_wind": ("v10", "m s**-1"),
    "instantaneous_10m_wind_gust": ("i10fg", "m s**-1"),
    "total_precipitation": ("tp", "m"),
}
TARGET = {"name": "Rub' al Khali (Empty Quarter)", "lat": 21.0, "lon": 51.0}  # same point as the Open-Meteo path
ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".cache" / "era5-cds"
SCHEMA = "arrakis-era5-cds-raw/1"


def fail(msg: str, code: int = 1) -> "None":
    print(f"era5-cds: {msg}", file=sys.stderr)
    sys.exit(code)


def check_config() -> list[str]:
    """Returns problems. Never reads or prints the key."""
    problems: list[str] = []
    for bad in (ROOT / ".cdsapirc", Path.cwd() / ".cdsapirc"):
        if bad.exists() and bad.resolve().parent != Path.home().resolve():
            problems.append(f"a .cdsapirc file exists inside the project/working folder ({bad}); move it to your home folder so it cannot be committed")
    env_ok = bool(os.environ.get("CDSAPI_URL") and os.environ.get("CDSAPI_KEY"))
    rc = Path(os.environ.get("CDSAPI_RC", str(Path.home() / ".cdsapirc")))
    if not env_ok and not rc.exists():
        problems.append(f"no CDS API configuration: create {rc} (see docs/REAL_DATA_ACQUISITION_WINDOWS.md) or set CDSAPI_URL and CDSAPI_KEY")
    return problems


def window(start: str, end: str) -> tuple[list[str], list[str], list[str]]:
    try:
        a, b = dt.date.fromisoformat(start), dt.date.fromisoformat(end)
    except ValueError:
        fail("--start and --end must be YYYY-MM-DD")
    if b < a:
        fail("--end is before --start")
    if (a.year, a.month) != (b.year, b.month):
        fail("keep the window inside ONE calendar month (the CDS day list is a cartesian product with month); run once per month")
    if (b - a).days > 30:
        fail("window too long")
    if b > dt.date.today() - dt.timedelta(days=10):
        fail("ERA5 final data lags real time; choose a window ending at least 10 days ago")
    days = [f"{d:02d}" for d in range(a.day, b.day + 1)]
    return [f"{a.year}"], [f"{a.month:02d}"], days


def build_request(start: str, end: str) -> dict:
    years, months, days = window(start, end)
    lat, lon = TARGET["lat"], TARGET["lon"]
    return {
        "product_type": ["reanalysis"],
        "variable": list(VARIABLES),
        "year": years, "month": months, "day": days,
        "time": [f"{h:02d}:00" for h in range(24)],
        "data_format": "netcdf",
        "download_format": "unarchived",
        # [North, West, South, East]: the target node and its eight neighbours (0.25 degree grid)
        "area": [lat + 0.25, lon - 0.25, lat - 0.25, lon + 0.25],
    }


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def unpack(downloaded: Path) -> list[Path]:
    """The CDS may deliver one NetCDF, or a zip of several (instantaneous + accumulated streams)."""
    if zipfile.is_zipfile(downloaded):
        out = downloaded.with_suffix("")
        out.mkdir(exist_ok=True)
        with zipfile.ZipFile(downloaded) as z:
            for n in z.namelist():
                if n.endswith("/") or ".." in n or n.startswith("/"):
                    fail(f"unsafe name in archive: {n}")
            z.extractall(out)
        return sorted(out.rglob("*.nc"))
    return [downloaded]


def extract(files: list[Path], request: dict, source_files: list[dict], retrieved_at: str, synthetic: bool = False) -> dict:
    import numpy as np
    import xarray as xr

    lat0, lon0 = TARGET["lat"], TARGET["lon"]
    picked: dict[str, dict] = {}
    times = None
    node = None
    tcoord = None
    for f in files:
        ds = xr.open_dataset(f, engine="h5netcdf")
        tname = "valid_time" if "valid_time" in ds.coords else ("time" if "time" in ds.coords else None)
        if tname is None:
            fail(f"{f.name}: no time coordinate (expected valid_time or time)")
        latn = "latitude" if "latitude" in ds.coords else "lat"
        lonn = "longitude" if "longitude" in ds.coords else "lon"
        sub = ds.sel({latn: lat0, lonn: lon0}, method="nearest")
        nlat, nlon = float(sub[latn]), float(sub[lonn])
        if abs(nlat - lat0) > 0.126 or abs(nlon - lon0) > 0.126:
            fail(f"{f.name}: nearest grid node {nlat},{nlon} is farther than half a cell from the target")
        if node and (node != (nlat, nlon)):
            fail("files disagree on the grid node")
        node = (nlat, nlon)
        for name, da in sub.data_vars.items():
            if "expver" in da.dims:  # ERA5 / ERA5T mixed-in-time files: take whichever version has data
                da = da.isel(expver=0).fillna(da.isel(expver=-1))
            vals = [None if (isinstance(v, float) and math.isnan(v)) else float(v) for v in np.asarray(da.values, dtype="float64").tolist()]
            t_iso = [np.datetime_as_string(t, unit="s") + "Z" for t in sub[tname].values]
            if times is None:
                times, tcoord = t_iso, tname
            elif times != t_iso:
                fail(f"{f.name}: variable {name} has a different time axis")
            picked[name] = {"units": str(da.attrs.get("units", "")), "longName": str(da.attrs.get("long_name", "")), "values": vals}
    missing = [req for req, (short, _) in VARIABLES.items() if short not in picked]
    if missing:
        fail(f"variables missing from the downloaded file(s): {missing}. Found: {sorted(picked)}")
    for req, (short, unit) in VARIABLES.items():
        if picked[short]["units"].replace(" ", "") != unit.replace(" ", ""):
            fail(f"unexpected unit for {short}: '{picked[short]['units']}' (expected '{unit}')")
    return {
        "schema": SCHEMA,
        "synthetic": synthetic,
        "datasetId": DATASET,
        "request": request,
        "cdsapiVersion": metadata.version("cdsapi") if not synthetic else None,
        "retrievedAt": retrieved_at,
        "files": source_files,
        "timeCoordinate": tcoord,
        "grid": {"targetLat": lat0, "targetLon": lon0, "nodeLat": node[0], "nodeLon": node[1], "targetName": TARGET["name"]},
        "time": times,
        "variables": {short: picked[short] for _, (short, _) in VARIABLES.items()},
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--start")
    ap.add_argument("--end")
    ap.add_argument("--id")
    ap.add_argument("--extract-only", metavar="NETCDF", help="skip the download; extract from a file you already have (provenance is then recorded as unknown retrieval time)")
    a = ap.parse_args()

    if a.check:
        probs = check_config()
        for lib in ("cdsapi", "xarray", "h5netcdf"):
            try:
                __import__(lib)
            except ImportError:
                probs.append(f"python package '{lib}' is not installed (pip install -r scripts/cds/requirements.txt)")
        print("OK: configuration and dependencies look fine (no network call made)" if not probs else "PROBLEMS:\n- " + "\n- ".join(probs))
        sys.exit(1 if probs else 0)

    if not (a.start and a.end):
        fail("give --start and --end (YYYY-MM-DD)")
    request = build_request(a.start, a.end)
    ident = a.id or f"era5-cds-rub-al-khali-{a.start[:7]}"
    if a.plan:
        print(json.dumps({"dataset": DATASET, "request": request, "target": TARGET, "output": str(CACHE / f"{ident}.raw.json")}, indent=2))
        return

    probs = check_config()
    if probs:
        fail("; ".join(probs))
    CACHE.mkdir(parents=True, exist_ok=True)
    target = CACHE / f"{ident}.download"
    retrieved = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    if a.extract_only:
        src = Path(a.extract_only)
        if not src.exists():
            fail(f"{src} not found")
        downloaded, retrieved = src, "unknown"
    else:
        import cdsapi
        print(f"Submitting request to the CDS (queue time varies; this can take minutes) ...", flush=True)
        try:
            cdsapi.Client().retrieve(DATASET, request, str(target))
        except Exception as e:  # the message never contains the key
            fail(f"download failed: {type(e).__name__}: {e}")
        downloaded = target
    files = unpack(downloaded)
    if not files:
        fail("no NetCDF file found in the download")
    meta = [{"name": f.name, "bytes": f.stat().st_size, "sha256": sha256_file(f)} for f in files]
    raw = extract(files, request, meta, retrieved)
    out = CACHE / f"{ident}.raw.json"
    out.write_text(json.dumps(raw, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {out}")
    for m in meta:
        print(f"  file {m['name']}  {m['bytes']} bytes  sha256 {m['sha256']}")
    print(f"  grid node {raw['grid']['nodeLat']} N {raw['grid']['nodeLon']} E, {len(raw['time'])} hourly samples, {raw['time'][0]} .. {raw['time'][-1]}")
    print(f"Next: npm run data:build-cds -- --raw {out.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
