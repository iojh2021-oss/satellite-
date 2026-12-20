"""
Small HTTP API exposing this ground station's status, upcoming passes and
captured telemetry/images, so the public web tracker (or anything else) can
poll it. Requires the app's own `X-API-Key` header on every request — this is
a private relay for the station owner, not a public satellite-connectivity
service, and it exposes none of the FM/transmit chain: it only serves files
already written to `data_dir` by capture.py.
"""
from __future__ import annotations

import time
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

STATE: dict = {"next_pass": None, "capturing": None, "last_capture": None, "started_at": time.time()}


def make_app(api_key: str, data_dir: Path, predict_fn, satellites: list,
             allowed_origins: list[str] | None = None) -> FastAPI:
    app = FastAPI(title="ground-station relay")
    # The API key is the real access control; CORS here only lets a browser
    # page (e.g. the GitHub Pages frontend) read the response. Restrict
    # allowed_origins in config if you don't want arbitrary sites polling it
    # (they'd still need the API key, but this is defense in depth).
    app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins or ["*"],
        allow_methods=["GET"],
        allow_headers=["X-API-Key"],
    )

    def auth(x_api_key: Optional[str]):
        if x_api_key != api_key:
            raise HTTPException(status_code=401, detail="invalid or missing X-API-Key")

    @app.get("/status")
    def status(x_api_key: Optional[str] = Header(None)):
        auth(x_api_key)
        return {**STATE, "uptime_s": round(time.time() - STATE["started_at"], 1)}

    @app.get("/passes")
    def passes(norad: int, hours: float = 48.0, x_api_key: Optional[str] = Header(None)):
        auth(x_api_key)
        sat = next((s for s in satellites if s.norad == norad), None)
        if sat is None:
            raise HTTPException(status_code=404, detail="not configured on this station")
        return predict_fn(norad, hours)

    @app.get("/files")
    def files(x_api_key: Optional[str] = Header(None)):
        auth(x_api_key)
        if not data_dir.exists():
            return []
        out = []
        for p in sorted(data_dir.rglob("*"), key=lambda p: p.stat().st_mtime, reverse=True)[:200]:
            if p.is_file():
                out.append({"name": p.relative_to(data_dir).as_posix(),
                            "size": p.stat().st_size, "mtime": p.stat().st_mtime})
        return out

    @app.get("/files/{path:path}")
    def file(path: str, x_api_key: Optional[str] = Header(None)):
        auth(x_api_key)
        target = (data_dir / path).resolve()
        if data_dir.resolve() not in target.parents or not target.is_file():
            raise HTTPException(status_code=404, detail="not found")
        return FileResponse(target)

    return app


def set_state(patch: dict):
    STATE.update(patch)
