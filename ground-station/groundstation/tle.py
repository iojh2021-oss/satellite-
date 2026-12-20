"""Fetch and cache orbital elements from CelesTrak (GP/OMM, CSV format).

Mirrors the browser-side logic in js/app.js: one request per group per
update window, cached to disk, and a 403 "has not updated" response is
treated as cache-still-valid rather than an error. See CelesTrak's usage
policy: https://celestrak.org/NORAD/elements/ and https://celestrak.org/usage-policy.php
"""
from __future__ import annotations

import csv
import io
import json
import time
from dataclasses import dataclass
from pathlib import Path

import requests
from sgp4.api import Satrec, WGS72

CELESTRAK = "https://celestrak.org/NORAD/elements/gp.php"
MIN_INTERVAL_S = 2 * 3600

STR_FIELDS = {
    "OBJECT_NAME", "OBJECT_ID", "EPOCH", "CENTER_NAME", "REF_FRAME",
    "TIME_SYSTEM", "MEAN_ELEMENT_THEORY", "CLASSIFICATION_TYPE",
    "ORIGINATOR", "CREATION_DATE",
}


@dataclass
class SatEntry:
    name: str
    norad: int
    satrec: Satrec


def _cache_paths(cache_dir: Path, group: str):
    return cache_dir / f"{group}.csv", cache_dir / f"{group}.meta.json"


def load_group(group: str, cache_dir: Path, session: requests.Session | None = None) -> list[SatEntry]:
    cache_dir.mkdir(parents=True, exist_ok=True)
    data_path, meta_path = _cache_paths(cache_dir, group)
    meta = {}
    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text())
        except Exception:
            meta = {}
    now = time.time()
    text = None

    if data_path.exists() and now - meta.get("fetched_at", 0) < MIN_INTERVAL_S:
        text = data_path.read_text()
    else:
        s = session or requests
        try:
            r = s.get(CELESTRAK, params={"GROUP": group, "FORMAT": "csv"}, timeout=30)
            meta["last_try_at"] = now
            if r.status_code == 403 and "has not updated" in r.text.lower() and data_path.exists():
                text = data_path.read_text()          # nothing new since last fetch; not an error
            elif r.ok and r.text.startswith("OBJECT_NAME"):
                text = r.text
                data_path.write_text(text)
                meta["fetched_at"] = now
            elif data_path.exists():
                text = data_path.read_text()
        except requests.RequestException:
            if data_path.exists():
                text = data_path.read_text()
        meta_path.write_text(json.dumps(meta))

    if not text:
        return []
    return parse_csv(text)


def parse_csv(text: str) -> list[SatEntry]:
    out = []
    reader = csv.DictReader(io.StringIO(text))
    for row in reader:
        try:
            om = {k: (v if k in STR_FIELDS else float(v)) for k, v in row.items() if v != ""}
            satrec = Satrec()
            # Verified arg order (python-sgp4 docs/source, Dec 2026):
            # whichconst, opsmode, satnum, epoch, bstar, ndot, nddot, ecco,
            # argpo, inclo, mo, no_kozai, nodeo. ndot/nddot are unused by the
            # propagator itself; OMM doesn't carry them so we pass 0.0.
            satrec.sgp4init(
                WGS72,
                "i",
                int(om["NORAD_CAT_ID"]),
                _epoch_to_sgp4_days(om["EPOCH"]),
                om.get("BSTAR", 0.0),
                0.0, 0.0,
                om["ECCENTRICITY"],
                _deg2rad(om["ARG_OF_PERICENTER"]),
                _deg2rad(om["INCLINATION"]),
                _deg2rad(om["MEAN_ANOMALY"]),
                om["MEAN_MOTION"] * 2 * 3.14159265358979 / 1440.0,
                _deg2rad(om["RA_OF_ASC_NODE"]),
            )
            out.append(SatEntry(name=row["OBJECT_NAME"], norad=int(om["NORAD_CAT_ID"]), satrec=satrec))
        except (KeyError, ValueError):
            continue                                   # skip malformed/partial rows rather than abort
    return out


def _deg2rad(d: float) -> float:
    return d * 3.14159265358979 / 180.0


def _epoch_to_sgp4_days(epoch_str: str) -> float:
    """OMM EPOCH ('YYYY-MM-DDTHH:MM:SS.ffffff') -> days since 1949-12-31 00:00 UT, SGP4's epoch."""
    import datetime
    dt = datetime.datetime.fromisoformat(epoch_str.replace("Z", ""))
    ref = datetime.datetime(1949, 12, 31)
    return (dt - ref).total_seconds() / 86400.0
