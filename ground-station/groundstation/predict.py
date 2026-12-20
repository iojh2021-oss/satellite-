"""
Orbital geometry: SGP4 propagation, coordinate transforms, look angles,
Doppler factor and pass prediction.

The coordinate-transform formulas (geodeticToEcf, eciToEcf, ecfToLookAngles,
dopplerFactor) are reimplemented here in Python to match satellite.js
(https://github.com/shashwatak/satellite-js) exactly, so that the same pass
times and Doppler numbers shown in the web UI (which uses satellite.js) are
reproduced on the ground station. GMST uses the standard Vallado/IAU-82
polynomial, the same one SGP4 libraries are built around.

Verified against satellite.js docs and source excerpts (Dec 2026):
https://shashwatak.github.io/satellite-js/docs/transforms
https://shashwatak.github.io/satellite-js/docs/doppler-factor
Not independently tested against a live satellite.js run — if pass times or
Doppler here disagree with the browser by more than a few seconds / a few Hz,
suspect a transcription bug and compare the two implementations line by line.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sgp4.api import Satrec, jday

WGS84_A = 6378.137          # km, semi-major axis
WGS84_B = 6356.7523142      # km, semi-minor axis
SPEED_OF_LIGHT_KM_S = 299792.458
EARTH_RADIUS_KM = 6371.0


@dataclass
class Vec3:
    x: float
    y: float
    z: float

    def sub(self, o: "Vec3") -> "Vec3":
        return Vec3(self.x - o.x, self.y - o.y, self.z - o.z)

    def dot(self, o: "Vec3") -> float:
        return self.x * o.x + self.y * o.y + self.z * o.z

    def norm(self) -> float:
        return math.sqrt(self.dot(self))


def gstime(dt: datetime) -> float:
    """Greenwich Mean Sidereal Time in radians (Vallado/IAU-82 formula)."""
    dt = dt.astimezone(timezone.utc)
    jd, fr = jday(dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second + dt.microsecond / 1e6)
    jd_full = jd + fr
    t = (jd_full - 2451545.0) / 36525.0
    seconds = (67310.54841 + (876600 * 3600 + 8640184.812866) * t
               + 0.093104 * t * t - 6.2e-6 * t * t * t)
    deg = (seconds % 86400.0) / 240.0           # 240 s of time == 1 deg
    return math.radians(deg % 360.0)


def geodetic_to_ecf(lat_rad: float, lon_rad: float, height_km: float) -> Vec3:
    f = (WGS84_A - WGS84_B) / WGS84_A
    e2 = 2 * f - f * f
    normal = WGS84_A / math.sqrt(1 - e2 * math.sin(lat_rad) ** 2)
    x = (normal + height_km) * math.cos(lat_rad) * math.cos(lon_rad)
    y = (normal + height_km) * math.cos(lat_rad) * math.sin(lon_rad)
    z = (normal * (1 - e2) + height_km) * math.sin(lat_rad)
    return Vec3(x, y, z)


def eci_to_ecf(eci: Vec3, gmst: float) -> Vec3:
    c, s = math.cos(gmst), math.sin(gmst)
    return Vec3(eci.x * c + eci.y * s, eci.x * -s + eci.y * c, eci.z)


def ecf_to_look_angles(lat_rad: float, lon_rad: float, observer_ecf: Vec3, sat_ecf: Vec3):
    r = sat_ecf.sub(observer_ecf)
    sin_lat, cos_lat = math.sin(lat_rad), math.cos(lat_rad)
    sin_lon, cos_lon = math.sin(lon_rad), math.cos(lon_rad)
    top_s = sin_lat * cos_lon * r.x + sin_lat * sin_lon * r.y - cos_lat * r.z
    top_e = -sin_lon * r.x + cos_lon * r.y
    top_z = cos_lat * cos_lon * r.x + cos_lat * sin_lon * r.y + sin_lat * r.z
    rng = math.sqrt(top_s * top_s + top_e * top_e + top_z * top_z)
    el = math.asin(top_z / rng) if rng > 0 else 0.0
    az = (math.atan2(-top_e, top_s) + math.pi) % (2 * math.pi)
    return az, el, rng


def doppler_factor(observer_ecf: Vec3, sat_ecf: Vec3, sat_vel_ecf_rotated_only: Vec3) -> float:
    """1 - range_rate/c. <1 means approaching (uplink/downlink shifted up)."""
    r = sat_ecf.sub(observer_ecf)
    rng = r.norm()
    if rng == 0:
        return 1.0
    range_rate = r.dot(sat_vel_ecf_rotated_only) / rng
    return 1.0 - range_rate / SPEED_OF_LIGHT_KM_S


@dataclass
class Station:
    name: str
    lat_deg: float
    lon_deg: float
    height_km: float = 0.0

    @property
    def lat_rad(self) -> float:
        return math.radians(self.lat_deg)

    @property
    def lon_rad(self) -> float:
        return math.radians(self.lon_deg)

    @property
    def ecf(self) -> Vec3:
        return geodetic_to_ecf(self.lat_rad, self.lon_rad, self.height_km)


@dataclass
class TrackPoint:
    time: datetime
    az_deg: float
    el_deg: float
    range_km: float
    doppler_factor: float


def track(satrec: Satrec, station: Station, when: datetime) -> TrackPoint | None:
    when = when.astimezone(timezone.utc)
    jd, fr = jday(when.year, when.month, when.day, when.hour, when.minute,
                  when.second + when.microsecond / 1e6)
    err, pos, vel = satrec.sgp4(jd, fr)
    if err != 0:
        return None
    gmst = gstime(when)
    sat_ecf = eci_to_ecf(Vec3(*pos), gmst)
    vel_rot = eci_to_ecf(Vec3(*vel), gmst)       # NOT true ECF velocity: dopplerFactor wants this
    obs_ecf = station.ecf
    az, el, rng = ecf_to_look_angles(station.lat_rad, station.lon_rad, obs_ecf, sat_ecf)
    factor = doppler_factor(obs_ecf, sat_ecf, vel_rot)
    return TrackPoint(when, math.degrees(az), math.degrees(el), rng, factor)


@dataclass
class Pass:
    aos: datetime
    los: datetime
    tca: datetime
    max_elevation_deg: float
    aos_azimuth_deg: float
    los_azimuth_deg: float


def predict_passes(satrec: Satrec, station: Station, start: datetime, hours: float = 48.0,
                    min_elevation_deg: float = 0.0, step_s: float = 30.0) -> list[Pass]:
    """
    Coarse scan for elevation sign changes, then bisection for AOS/LOS and a
    parabolic refinement for TCA (time of closest approach / max elevation).
    This is a standard rise/set search, not a from-memory recollection of any
    specific library's internals.
    """
    passes: list[Pass] = []
    t = start.astimezone(timezone.utc)
    end = t + timedelta(hours=hours)
    prev = track(satrec, station, t)
    prev_t = t
    in_pass = False
    aos_t = aos_az = None
    peak_t, peak_el = t, -90.0

    def refine_crossing(t_lo, el_lo, t_hi, el_hi):
        for _ in range(20):
            t_mid = t_lo + (t_hi - t_lo) / 2
            p = track(satrec, station, t_mid)
            if p is None:
                return t_mid
            if (p.el_deg > min_elevation_deg) == (el_lo > min_elevation_deg):
                t_lo, el_lo = t_mid, p.el_deg
            else:
                t_hi, el_hi = t_mid, p.el_deg
        return t_lo + (t_hi - t_lo) / 2

    while t <= end:
        t += timedelta(seconds=step_s)
        cur = track(satrec, station, t)
        if cur is None:
            prev, prev_t = cur, t
            continue
        if not in_pass and cur.el_deg > min_elevation_deg and (prev is None or prev.el_deg <= min_elevation_deg):
            aos_t = refine_crossing(prev_t, prev.el_deg if prev else -90, t, cur.el_deg)
            aos_az = track(satrec, station, aos_t).az_deg
            in_pass, peak_t, peak_el = True, aos_t, cur.el_deg
        if in_pass and cur.el_deg > peak_el:
            peak_t, peak_el = t, cur.el_deg
        if in_pass and cur.el_deg <= min_elevation_deg and prev is not None and prev.el_deg > min_elevation_deg:
            los_t = refine_crossing(prev_t, prev.el_deg, t, cur.el_deg)
            los_az = track(satrec, station, los_t).az_deg
            # parabolic refine of TCA using three samples around peak_t
            h = 5.0
            a = track(satrec, station, peak_t - timedelta(seconds=h))
            b = track(satrec, station, peak_t)
            c = track(satrec, station, peak_t + timedelta(seconds=h))
            tca = peak_t
            if a and b and c:
                denom = (a.el_deg - 2 * b.el_deg + c.el_deg)
                if abs(denom) > 1e-9:
                    dt = 0.5 * h * (a.el_deg - c.el_deg) / denom
                    tca = peak_t + timedelta(seconds=dt)
            tca_pt = track(satrec, station, tca) or b
            passes.append(Pass(aos_t, los_t, tca, tca_pt.el_deg, aos_az, los_az))
            in_pass = False
        prev, prev_t = cur, t
    return passes
