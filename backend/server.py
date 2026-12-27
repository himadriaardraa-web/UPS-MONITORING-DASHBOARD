#!/usr/bin/env python3
"""
Optional Zero-Dependency Backend for the UPS Monitoring Dashboard.
Implements the Fig. 5 architecture from COMSNETS 2026:
  - Local DB (SQLite table: readings)
  - Events DB (SQLite table: events)
  - ThingSpeak mirror endpoint
  - ESP32 bulk JSON ingestion endpoint
  - Python Section IV-D outage detection & region labelling pipeline

Run:
    python backend/server.py
Then open:
    http://localhost:8080
"""

from __future__ import annotations

import json
import os
import sqlite3
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DB_PATH = Path(__file__).resolve().parent / "ups_monitoring.db"

SAMPLE_INTERVAL_MS = 3000
N_HIST = 100
N_TAPER = 20
ONSET_RATIO = 0.10
DEEP_OUTAGE_RATIO = 0.05
CHARGE_START_RATIO = 1.50
CHARGE_END_RATIO = 1.12
MAX_SEARCH_SAMPLES = 80


def init_db() -> None:
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS readings (
                device_id TEXT NOT NULL,
                ts_ms INTEGER NOT NULL,
                input_current REAL NOT NULL,
                output_current REAL NOT NULL,
                label TEXT NOT NULL DEFAULT 'normal',
                PRIMARY KEY (device_id, ts_ms)
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS events (
                id TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                start_time INTEGER NOT NULL,
                end_time INTEGER NOT NULL,
                duration_sec REAL NOT NULL,
                stabilisation_start INTEGER,
                stabilisation_end INTEGER,
                charging_start INTEGER,
                charging_end INTEGER,
                baseline REAL NOT NULL,
                peak_current REAL NOT NULL,
                avg_output_current REAL NOT NULL,
                pattern TEXT NOT NULL,
                pattern_label TEXT NOT NULL,
                abnormal INTEGER NOT NULL,
                incomplete INTEGER NOT NULL
            )
            """
        )
        conn.commit()


def is_non_increasing_window(samples: list[dict[str, Any]], start: int, length: int, tol: float) -> bool:
    if start + length > len(samples):
        return False
    first = samples[start]["input"]
    last = samples[start + length - 1]["input"]
    if last > first - 0.15:
        return False
    ok = 0
    total = length - 1
    for k in range(total):
        c = samples[start + k]["input"]
        nxt = samples[start + k + 1]["input"]
        if nxt <= c + tol:
            ok += 1
        elif nxt - c > tol * 3.5:
            return False
    return ok >= int(total * 0.85)


def detect_outages(device_id: str, raw_rows: list[tuple[int, float, float]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Python implementation of Section IV-D outage detection and region labelling."""
    if not raw_rows:
        return [], []

    samples = [
        {"t": int(t), "input": float(inp), "output": float(outp), "label": "normal"}
        for t, inp, outp in sorted(raw_rows, key=lambda r: r[0])
    ]
    n = len(samples)
    history: list[float] = []
    history_sum = 0.0
    min_hist = min(20, n)
    events: list[dict[str, Any]] = []

    i = 0
    while i < n:
        cur = samples[i]
        baseline = (history_sum / len(history)) if len(history) >= min_hist else None

        if baseline is not None and baseline > 0.35 and cur["input"] <= ONSET_RATIO * baseline:
            b_outage = baseline
            onset_idx = i
            deep_thresh = max(DEEP_OUTAGE_RATIO * b_outage, 0.05)

            j = i
            while j < n and samples[j]["input"] <= deep_thresh:
                samples[j]["label"] = "outage"
                j += 1
            if j == onset_idx:
                samples[onset_idx]["label"] = "outage"
                j = onset_idx + 1
            outage_end_idx = j - 1

            charge_start_thresh = CHARGE_START_RATIO * b_outage
            search_limit = min(n - 1, outage_end_idx + MAX_SEARCH_SAMPLES)
            charge_start_idx = -1
            peak_current = 0.0

            for k in range(outage_end_idx + 1, search_limit + 1):
                val = samples[k]["input"]
                if val > peak_current:
                    peak_current = val
                if val >= charge_start_thresh:
                    win_len = min(N_TAPER, n - k)
                    tol = max(0.08, b_outage * 0.035)
                    if win_len >= 6 and is_non_increasing_window(samples, k, win_len, tol):
                        charge_start_idx = k
                        break

            avg_out = sum(s["output"] for s in samples[onset_idx : outage_end_idx + 1]) / (outage_end_idx - onset_idx + 1)
            event_id = f"evt-{device_id}-{samples[onset_idx]['t']}"

            if charge_start_idx != -1:
                stab_start = outage_end_idx + 1
                stab_end = charge_start_idx - 1
                max_stab = 0.0
                for k in range(stab_start, stab_end + 1):
                    samples[k]["label"] = "stabilisation"
                    max_stab = max(max_stab, samples[k]["input"])

                charge_end = min(n - 1, charge_start_idx + N_TAPER - 1)
                taper_stop = max(b_outage * CHARGE_END_RATIO, b_outage + 0.25)
                for k in range(charge_start_idx, min(n, charge_start_idx + 160)):
                    samples[k]["label"] = "charging"
                    peak_current = max(peak_current, samples[k]["input"])
                    charge_end = k
                    if k >= charge_start_idx + 8 and samples[k]["input"] <= taper_stop:
                        break

                has_surge = peak_current >= b_outage * 2.15 or max_stab > peak_current * 1.08
                pattern = "pattern1" if has_surge else "pattern2"
                pattern_label = "Pattern 1 — Surge & Charging" if has_surge else "Pattern 2 — Smooth Recovery"

                events.append({
                    "id": event_id,
                    "device_id": device_id,
                    "start_time": samples[onset_idx]["t"],
                    "end_time": samples[outage_end_idx]["t"],
                    "duration_sec": max(3.0, (samples[outage_end_idx]["t"] - samples[onset_idx]["t"]) / 1000.0 + 3.0),
                    "stabilisation_start": samples[stab_start]["t"] if stab_start <= stab_end else None,
                    "stabilisation_end": samples[stab_end]["t"] if stab_start <= stab_end else None,
                    "charging_start": samples[charge_start_idx]["t"],
                    "charging_end": samples[charge_end]["t"],
                    "baseline": round(b_outage, 2),
                    "peak_current": round(peak_current, 2),
                    "avg_output_current": round(avg_out, 2),
                    "pattern": pattern,
                    "pattern_label": pattern_label,
                    "abnormal": 0,
                    "incomplete": 0,
                })
                i = charge_end + 1
                continue
            else:
                after = n - 1 - outage_end_idx
                incomplete = 1 if (outage_end_idx == n - 1 or after < 12) else 0
                events.append({
                    "id": event_id,
                    "device_id": device_id,
                    "start_time": samples[onset_idx]["t"],
                    "end_time": samples[outage_end_idx]["t"],
                    "duration_sec": max(3.0, (samples[outage_end_idx]["t"] - samples[onset_idx]["t"]) / 1000.0 + 3.0),
                    "stabilisation_start": None,
                    "stabilisation_end": None,
                    "charging_start": None,
                    "charging_end": None,
                    "baseline": round(b_outage, 2),
                    "peak_current": round(peak_current, 2),
                    "avg_output_current": round(avg_out, 2),
                    "pattern": "ongoing" if incomplete else "pattern3",
                    "pattern_label": "Ongoing Outage / Awaiting Recovery" if incomplete else "Pattern 3 — No Charging (Fault)",
                    "abnormal": 0 if incomplete else 1,
                    "incomplete": incomplete,
                })
                i = outage_end_idx + 1
                continue

        if cur["input"] > 0.2:
            history.append(cur["input"])
            history_sum += cur["input"]
            if len(history) > N_HIST:
                history_sum -= history.pop(0)
        i += 1

    return samples, events


def recompute_device(device_id: str) -> dict[str, Any]:
    with sqlite3.connect(DB_PATH) as conn:
        rows = conn.execute(
            "SELECT ts_ms, input_current, output_current FROM readings WHERE device_id = ? ORDER BY ts_ms ASC",
            (device_id,),
        ).fetchall()
        labelled, events = detect_outages(device_id, rows)

        conn.executemany(
            "UPDATE readings SET label = ? WHERE device_id = ? AND ts_ms = ?",
            [(s["label"], device_id, s["t"]) for s in labelled],
        )
        conn.execute("DELETE FROM events WHERE device_id = ?", (device_id,))
        conn.executemany(
            """
            INSERT INTO events (
                id, device_id, start_time, end_time, duration_sec,
                stabilisation_start, stabilisation_end, charging_start, charging_end,
                baseline, peak_current, avg_output_current, pattern, pattern_label,
                abnormal, incomplete
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    e["id"], e["device_id"], e["start_time"], e["end_time"], e["duration_sec"],
                    e["stabilisation_start"], e["stabilisation_end"], e["charging_start"], e["charging_end"],
                    e["baseline"], e["peak_current"], e["avg_output_current"], e["pattern"], e["pattern_label"],
                    e["abnormal"], e["incomplete"],
                )
                for e in events
            ],
        )
        conn.commit()
    return {"readings": len(labelled), "events": len(events)}


def parse_timestamp_ms(val: Any) -> int:
    if isinstance(val, (int, float)):
        return int(val * 1000 if val < 1e12 else val)
    text = str(val).strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


class DashboardHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(ROOT_DIR), **kwargs)

    def _send_json(self, payload: Any, status: int = HTTPStatus.OK) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)

        if parsed.path == "/api/health":
            self._send_json({"status": "ok", "db": str(DB_PATH.name)})
            return

        if parsed.path == "/api/updates":
            with sqlite3.connect(DB_PATH) as conn:
                ids = [r[0] for r in conn.execute("SELECT DISTINCT device_id FROM readings ORDER BY device_id")]
                devices = []
                for dev_id in ids:
                    latest = conn.execute(
                        "SELECT ts_ms, input_current, output_current FROM readings WHERE device_id = ? ORDER BY ts_ms DESC LIMIT 1",
                        (dev_id,),
                    ).fetchone()
                    evt = conn.execute(
                        "SELECT start_time, end_time, abnormal, pattern_label FROM events WHERE device_id = ? ORDER BY start_time DESC LIMIT 1",
                        (dev_id,),
                    ).fetchone()
                    if latest:
                        devices.append({
                            "id": dev_id,
                            "last_timestamp": latest[0],
                            "input_current": latest[1],
                            "output_current": latest[2],
                            "has_fault": bool(evt and evt[2]),
                            "last_outage": {
                                "start_time": evt[0],
                                "end_time": evt[1],
                                "pattern_label": evt[3],
                            } if evt else None,
                        })
            self._send_json({"devices": devices})
            return

        if parsed.path == "/api/series":
            dev_id = qs.get("device", ["1"])[0]
            start = int(qs.get("start", [0])[0])
            end = int(qs.get("end", [9999999999999])[0])
            with sqlite3.connect(DB_PATH) as conn:
                rows = conn.execute(
                    "SELECT ts_ms, input_current, output_current, label FROM readings WHERE device_id = ? AND ts_ms BETWEEN ? AND ? ORDER BY ts_ms ASC",
                    (dev_id, start, end),
                ).fetchall()
            self._send_json({
                "device_id": dev_id,
                "samples": [{"t": r[0], "input": r[1], "output": r[2], "label": r[3]} for r in rows],
            })
            return

        if parsed.path == "/api/outages":
            dev_id = qs.get("device", [None])[0]
            with sqlite3.connect(DB_PATH) as conn:
                if dev_id and dev_id != "all":
                    rows = conn.execute(
                        "SELECT id, device_id, start_time, end_time, duration_sec, baseline, peak_current, pattern, pattern_label, abnormal, charging_end FROM events WHERE device_id = ? ORDER BY start_time DESC",
                        (dev_id,),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT id, device_id, start_time, end_time, duration_sec, baseline, peak_current, pattern, pattern_label, abnormal, charging_end FROM events ORDER BY start_time DESC"
                    ).fetchall()
            self._send_json({
                "events": [
                    {
                        "id": r[0],
                        "device_id": r[1],
                        "start_time": r[2],
                        "end_time": r[3],
                        "duration_sec": r[4],
                        "baseline": r[5],
                        "peak_current": r[6],
                        "pattern": r[7],
                        "pattern_label": r[8],
                        "abnormal": bool(r[9]),
                        "charging_end": r[10],
                    }
                    for r in rows
                ]
            })
            return

        super().do_GET()

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)

        if parsed.path == "/api/ingest":
            body = self._read_json()
            dev_id = str(body.get("device_id", "1"))
            updates = body.get("updates") or body.get("readings") or []
            rows = []
            for item in updates:
                ts_raw = item.get("created_at") or item.get("timestamp") or item.get("t")
                inp = item.get("input_current", item.get("field1"))
                outp = item.get("output_current", item.get("field2", 0))
                if ts_raw is None or inp is None:
                    continue
                rows.append((dev_id, parse_timestamp_ms(ts_raw), float(inp), float(outp)))
            with sqlite3.connect(DB_PATH) as conn:
                conn.executemany(
                    "INSERT OR REPLACE INTO readings (device_id, ts_ms, input_current, output_current) VALUES (?, ?, ?, ?)",
                    rows,
                )
                conn.commit()
            stats = recompute_device(dev_id)
            self._send_json({"ok": True, "device_id": dev_id, "ingested": len(rows), **stats})
            return

        if parsed.path == "/api/sync-thingspeak":
            body = self._read_json()
            dev_id = str(body.get("device_id", "1"))
            channel = str(body.get("channel_id", "")).strip()
            api_key = str(body.get("read_api_key", "")).strip()
            results = int(body.get("results", 1500))
            field_in = str(body.get("field_in", "field1"))
            field_out = str(body.get("field_out", "field2"))
            params = {"results": str(max(50, min(8000, results)))}
            if api_key:
                params["api_key"] = api_key
            url = f"https://api.thingspeak.com/channels/{channel}/feeds.json?{urllib.parse.urlencode(params)}"
            try:
                with urllib.request.urlopen(url, timeout=15) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                feeds = payload.get("feeds", [])
                rows = []
                for f in feeds:
                    if f.get("created_at") and f.get(field_in) is not None:
                        rows.append((
                            dev_id,
                            parse_timestamp_ms(f["created_at"]),
                            float(f[field_in]),
                            float(f.get(field_out) or 0),
                        ))
                with sqlite3.connect(DB_PATH) as conn:
                    conn.executemany(
                        "INSERT OR REPLACE INTO readings (device_id, ts_ms, input_current, output_current) VALUES (?, ?, ?, ?)",
                        rows,
                    )
                    conn.commit()
                stats = recompute_device(dev_id)
                self._send_json({"ok": True, "device_id": dev_id, "synced": len(rows), **stats})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=HTTPStatus.BAD_GATEWAY)
            return

        self._send_json({"error": "Not found"}, status=HTTPStatus.NOT_FOUND)


def main() -> None:
    init_db()
    port = int(os.environ.get("PORT", "8080"))
    server = ThreadingHTTPServer(("0.0.0.0", port), DashboardHandler)
    print(f"UPS Monitoring Dashboard running at http://localhost:{port}")
    print(f"SQLite Local DB & Events DB: {DB_PATH}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server...")
        server.server_close()


if __name__ == "__main__":
    main()
