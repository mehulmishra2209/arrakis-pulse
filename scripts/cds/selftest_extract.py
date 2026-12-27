#!/usr/bin/env python3
"""Offline self-test of fetch_era5_cds.extract() on a SYNTHETIC NetCDF shaped like a CDS download. No network, no credentials.
The synthetic file is created in a temp folder, flagged synthetic, and never written to datasets/."""
import sys, tempfile, json, hashlib
from pathlib import Path
import numpy as np, pandas as pd, xarray as xr
sys.path.insert(0, str(Path(__file__).parent))
import fetch_era5_cds as f

def make(path: Path, hours=48, expver=False):
    t = pd.date_range("2025-07-01", periods=hours, freq="h")
    lat = np.array([21.25, 21.0, 20.75]); lon = np.array([50.75, 51.0, 51.25])
    shape = (hours, 3, 3)
    base = 300 + 8 * np.sin(np.arange(hours) / 24 * 2 * np.pi)
    arr = lambda v: np.broadcast_to(np.asarray(v, dtype="float32").reshape(-1, 1, 1), shape).copy()
    data = {"t2m": (arr(base), "K"), "d2m": (arr(base - 20), "K"), "u10": (arr(np.full(hours, 3.0)), "m s**-1"),
            "v10": (arr(np.full(hours, 4.0)), "m s**-1"), "i10fg": (arr(np.full(hours, 9.0)), "m s**-1"), "tp": (arr(np.full(hours, 0.0002)), "m")}
    dv = {}
    for k, (v, u) in data.items():
        if expver:
            v = np.stack([v, np.full_like(v, np.nan)], axis=1); dims = ("valid_time", "expver", "latitude", "longitude")
        else:
            dims = ("valid_time", "latitude", "longitude")
        dv[k] = (dims, v, {"units": u, "long_name": k})
    coords = {"valid_time": t, "latitude": lat, "longitude": lon}
    if expver: coords["expver"] = np.array([1, 5])
    xr.Dataset(dv, coords=coords).to_netcdf(path, engine="h5netcdf")

ok = True
for expver in (False, True):
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "synthetic.nc"; make(p, expver=expver)
        meta = [{"name": p.name, "bytes": p.stat().st_size, "sha256": f.sha256_file(p)}]
        raw = f.extract([p], f.build_request("2025-07-01", "2025-07-02") if False else {}, meta, "2025-07-03T00:00:00Z", synthetic=True)
        checks = {
            "synthetic flag": raw["synthetic"] is True,
            "48 hours": len(raw["time"]) == 48,
            "first time": raw["time"][0] == "2025-07-01T00:00:00Z",
            "node": raw["grid"]["nodeLat"] == 21.0 and raw["grid"]["nodeLon"] == 51.0,
            "tp value": abs(raw["variables"]["tp"]["values"][0] - 0.0002) < 1e-9,
            "all variables": sorted(raw["variables"]) == sorted(["t2m", "d2m", "u10", "v10", "i10fg", "tp"]),
            "no nulls": all(v is not None for var in raw["variables"].values() for v in var["values"]),
        }
        for k, v in checks.items():
            print(("PASS " if v else "FAIL ") + f"expver={expver}: {k}"); ok &= v
        (Path(tempfile.gettempdir()) / f"era5-selftest-raw-{int(expver)}.json").write_text(json.dumps(raw))
# wrong unit must be rejected
with tempfile.TemporaryDirectory() as d:
    p = Path(d) / "bad.nc"; make(p)
    ds = xr.open_dataset(p, engine="h5netcdf").load(); ds["tp"].attrs["units"] = "mm"; ds.close(); ds.to_netcdf(p.with_name("bad2.nc"), engine="h5netcdf")
    try:
        f.extract([p.with_name("bad2.nc")], {}, [{"name": "x", "bytes": 1, "sha256": "0" * 64}], "x", synthetic=True); print("FAIL wrong unit accepted"); ok = False
    except SystemExit:
        print("PASS wrong unit rejected")
sys.exit(0 if ok else 1)
