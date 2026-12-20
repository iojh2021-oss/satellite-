#!/usr/bin/env python3
"""Entry point: load config.local.yaml, start the relay API and the pass
scheduler side by side. Usage: python3 run.py [path/to/config.local.yaml]
"""
from __future__ import annotations

import logging
import sys
import threading
from pathlib import Path

import uvicorn
import yaml

from groundstation import capture, predict, relay_api, tle

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
log = logging.getLogger("groundstation.run")


def main():
    cfg_path = Path(sys.argv[1] if len(sys.argv) > 1 else "config.local.yaml")
    if not cfg_path.exists():
        log.error("config file not found: %s (copy config.yaml to config.local.yaml first)", cfg_path)
        sys.exit(1)
    cfg = yaml.safe_load(cfg_path.read_text())

    missing = capture.check_tools()
    if missing:
        log.warning("missing external tools, captures will fail until installed: %s", ", ".join(missing))

    station = predict.Station(cfg["station"]["name"], cfg["station"]["latitude_deg"],
                               cfg["station"]["longitude_deg"], cfg["station"].get("height_km", 0.0))
    data_dir = Path(cfg.get("data_dir", "./data"))
    cache_dir = Path(cfg.get("cache_dir", "./cache"))
    sats = [capture.SatConfig(s["name"], s["norad"], s["downlink_hz"]) for s in cfg["satellites"]]
    sdr = capture.SdrConfig(**cfg.get("sdr", {}))

    entries_by_norad: dict[int, tle.SatEntry] = {}
    for group in cfg["tle_groups"]:
        for e in tle.load_group(group, cache_dir):
            entries_by_norad[e.norad] = e
    missing_norad = [s.norad for s in sats if s.norad not in entries_by_norad]
    if missing_norad:
        log.warning("no TLE found for NORAD ids %s — they won't be scheduled until "
                     "a configured tle_groups entry includes them", missing_norad)

    def predict_fn(norad: int, hours: float):
        entry = entries_by_norad.get(norad)
        if entry is None:
            return []
        from datetime import datetime, timezone
        passes = predict.predict_passes(entry.satrec, station, datetime.now(timezone.utc), hours=hours)
        return [{"aos": p.aos.isoformat(), "los": p.los.isoformat(), "tca": p.tca.isoformat(),
                 "max_elevation_deg": round(p.max_elevation_deg, 1),
                 "aos_azimuth_deg": round(p.aos_azimuth_deg, 1),
                 "los_azimuth_deg": round(p.los_azimuth_deg, 1)} for p in passes]

    app = relay_api.make_app(cfg["relay"]["api_key"], data_dir, predict_fn, sats,
                              allowed_origins=cfg["relay"].get("allowed_origins"))

    t = threading.Thread(
        target=capture.run_forever,
        args=(sats, entries_by_norad, station, sdr, data_dir,
              cfg.get("min_elevation_deg", 10), cfg.get("pass_margin_s", 45)),
        kwargs={"state_cb": relay_api.set_state},
        daemon=True,
    )
    t.start()

    uvicorn.run(app, host=cfg["relay"].get("host", "0.0.0.0"), port=cfg["relay"].get("port", 8787))


if __name__ == "__main__":
    main()
