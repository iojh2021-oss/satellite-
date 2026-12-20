"""
Schedule and run SDR captures around satellite passes.

Pipeline for each pass (confirmed building blocks only — see README):
  rtl_fm -f <carrier> -s <rate> -g <gain>        # demodulate FM to raw audio
    | nc -u 127.0.0.1 <udp_port>                 # stream it over UDP
  gr_satellites <name> --udp --udp_port <port> --samp_rate <rate>
    --kiss_out <path> --dump_path <path> --telemetry_output <path>

`gr_satellites --udp` + `nc` streaming a demodulator's output is the pattern
documented at https://gr-satellites.readthedocs.io/en/latest/command_line.html
("gr_satellites FUNcube-1 --udp --samp_rate 48e3 ... nc can also be a very
useful tool for streaming"). There is no documented `--rtlsdr` or similar
direct-hardware flag on gr_satellites itself — hardware is always fed in via
an external tool.

Doppler correction: this script does NOT retune the SDR mid-pass. For VHF/UHF
amateur downlinks the Doppler shift is at most a few kHz, which commonly sits
inside the receiver's own demodulation bandwidth — a judgement from general
link-budget reasoning, not verified against a specific pass in this project.
If signals are weak near AOS/LOS, that is the first thing to suspect. Active
retuning (e.g. restarting rtl_fm every few seconds at the Doppler-corrected
frequency computed by predict.track(), or using a tool built for this such as
gr-gpredict-doppler) is a reasonable next step but is not implemented here.
"""
from __future__ import annotations

import logging
import shutil
import signal
import subprocess
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import predict
from .tle import SatEntry

log = logging.getLogger("groundstation.capture")


@dataclass
class SatConfig:
    name: str
    norad: int
    downlink_hz: int


@dataclass
class SdrConfig:
    sample_rate_hz: int = 48000
    gain: str = "auto"
    device_index: int = 0
    udp_port_base: int = 7373


def check_tools() -> list[str]:
    """Return names of required external tools that are missing from PATH."""
    missing = [t for t in ("rtl_fm", "nc", "gr_satellites") if shutil.which(t) is None]
    return missing


class PassCapture:
    def __init__(self, sat: SatConfig, sdr: SdrConfig, data_dir: Path, slot: int = 0):
        self.sat = sat
        self.sdr = sdr
        self.data_dir = data_dir
        self.port = sdr.udp_port_base + slot
        self._procs: list[subprocess.Popen] = []

    def start(self):
        self.data_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        base = self.data_dir / f"{stamp}_{self.sat.name.replace(' ', '_')}"
        rtl = subprocess.Popen(
            ["rtl_fm", "-f", str(self.sat.downlink_hz), "-s", str(self.sdr.sample_rate_hz),
             "-g", str(self.sdr.gain), "-d", str(self.sdr.device_index)],
            stdout=subprocess.PIPE,
        )
        nc = subprocess.Popen(["nc", "-u", "127.0.0.1", str(self.port)], stdin=rtl.stdout)
        rtl.stdout.close()                               # let nc hold the only read end
        gs = subprocess.Popen([
            "gr_satellites", self.sat.name,
            "--udp", "--udp_port", str(self.port), "--samp_rate", str(self.sdr.sample_rate_hz),
            "--kiss_out", str(base.with_suffix(".kiss")),
            "--dump_path", str(self.data_dir / f"{stamp}_{self.sat.name.replace(' ', '_')}_dump"),
            "--telemetry_output", str(base.with_suffix(".telemetry.txt")),
        ])
        self._procs = [rtl, nc, gs]
        log.info("capture started: %s on UDP %d (%s)", self.sat.name, self.port, base.name)

    def stop(self):
        for p in reversed(self._procs):                 # gr_satellites first, then nc, then rtl_fm
            if p.poll() is None:
                p.send_signal(signal.SIGTERM)
        deadline = time.time() + 5
        for p in reversed(self._procs):
            remaining = max(0.0, deadline - time.time())
            try:
                p.wait(timeout=remaining)
            except subprocess.TimeoutExpired:
                p.kill()
        log.info("capture stopped: %s", self.sat.name)


def run_forever(satellites: list[SatConfig], entries_by_norad: dict[int, SatEntry],
                 station: predict.Station, sdr: SdrConfig, data_dir: Path,
                 min_elevation_deg: float, margin_s: int,
                 state_cb=None):
    """
    Blocking loop: find the next pass across all configured satellites,
    sleep until (AOS - margin), capture through LOS, repeat.
    `state_cb(dict)` is called with status updates for the relay API to expose.
    """
    while True:
        upcoming = []
        now = datetime.now(timezone.utc)
        for sat in satellites:
            entry = entries_by_norad.get(sat.norad)
            if entry is None:
                continue
            passes = predict.predict_passes(entry.satrec, station, now, hours=12,
                                             min_elevation_deg=min_elevation_deg)
            for p in passes:
                upcoming.append((p, sat))
        if not upcoming:
            if state_cb:
                state_cb({"next_pass": None})
            time.sleep(300)
            continue
        upcoming.sort(key=lambda t: t[0].aos)
        nxt, sat = upcoming[0]
        if state_cb:
            state_cb({"next_pass": {
                "satellite": sat.name, "norad": sat.norad,
                "aos": nxt.aos.isoformat(), "los": nxt.los.isoformat(),
                "max_elevation_deg": nxt.max_elevation_deg,
            }})
        wait_s = (nxt.aos - timedelta(seconds=margin_s) - datetime.now(timezone.utc)).total_seconds()
        if wait_s > 0:
            time.sleep(min(wait_s, 1800))                # wake periodically; re-evaluate (TLE may update)
            continue
        cap = PassCapture(sat, sdr, data_dir)
        cap.start()
        if state_cb:
            state_cb({"capturing": sat.name})
        sleep_s = max(0.0, (nxt.los - datetime.now(timezone.utc)).total_seconds())
        time.sleep(sleep_s)
        cap.stop()
        if state_cb:
            state_cb({"capturing": None, "last_capture": {
                "satellite": sat.name, "aos": nxt.aos.isoformat(), "los": nxt.los.isoformat(),
            }})
