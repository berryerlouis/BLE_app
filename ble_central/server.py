"""aiohttp web server: serves the static dashboard, tracks per-device state/logs by session,
and broadcasts live BLE data over a websocket so several satellites can be shown at once.
"""
from __future__ import annotations

import asyncio
import io
import json
import logging
import math
import os
import platform
import shutil
import subprocess
import tempfile
import time
import zipfile
from collections import deque
from pathlib import Path
from urllib.parse import urlparse

from aiohttp import WSMsgType, web

from . import firmware, update
from .db import Database, DEFAULT_DB_PATH, DEFAULT_IMPACT_THRESHOLD, DEFAULT_ROTATION_THRESHOLD

log = logging.getLogger("web_server")
user_action_log = logging.getLogger("user_actions")

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"
DEFAULT_LOGS_DIR = Path(__file__).resolve().parent.parent / "logs"
MAX_LOG_ENTRIES_PER_DEVICE = 2000
MAX_IMPACT_THRESHOLD = 200.0
MAX_ROTATION_THRESHOLD = 2000.0
GLOBAL_THRESHOLD_KEYS = ("impact_threshold", "rotation_threshold")
ROTATION_ALERT_KEY = "rotation_alert_enabled"


def create_app(
    data_queue: "asyncio.Queue[dict]",
    db_path: Path | str = DEFAULT_DB_PATH,
    logs_dir: Path | str = DEFAULT_LOGS_DIR,
    telemetry_config: dict | None = None,
) -> web.Application:
    telemetry_config = telemetry_config or {}
    app = web.Application(
        middlewares=[_same_origin_middleware, _user_action_middleware, _static_no_cache_middleware]
    )
    app["websockets"] = set()
    app["background_tasks"] = set()
    app["data_queue"] = data_queue
    app["db_queue"] = asyncio.Queue()
    app["websocket_imu_interval_s"] = telemetry_config.get("websocket_imu_interval_ms", 200) / 1000
    app["persistence_imu_interval_s"] = telemetry_config.get("persistence_imu_interval_ms", 200) / 1000
    app["last_websocket_imu"] = {}
    app["last_persisted_imu"] = {}
    app["last_summary_enqueued"] = {}
    app["logs_dir"] = Path(logs_dir)
    app["db_path"] = Path(db_path)
    app["devices"] = {}  # device_id -> summary dict
    app["logs"] = {}  # device_id -> deque of raw messages for active session
    app["alert_active"] = {}  # (device_id, kind) -> last sample was above its threshold
    app["active_session"] = None
    app["db"] = Database(db_path)
    app["global_thresholds"] = {
        "impact_threshold": DEFAULT_IMPACT_THRESHOLD,
        "rotation_threshold": DEFAULT_ROTATION_THRESHOLD,
        ROTATION_ALERT_KEY: True,
    }
    app["firmware_lock"] = asyncio.Lock()
    firmware.ensure_firmware_dir()

    app.router.add_get("/", index_handler)
    app.router.add_get("/ws", websocket_handler)
    
    # Device routes
    app.router.add_get("/api/devices", list_devices_handler)
    app.router.add_get("/api/devices/{device_id}/log", device_log_handler)
    app.router.add_delete("/api/devices/{device_id}", delete_device_handler)
    app.router.add_post("/api/devices/{device_id}/label", set_device_label_handler)
    app.router.add_post("/api/devices/{device_id}/impact/reset", reset_device_impact_handler)
    app.router.add_get("/api/settings/thresholds", get_global_thresholds_handler)
    app.router.add_post("/api/settings/thresholds", set_global_thresholds_handler)

    # Session (Match) routes
    app.router.add_get("/api/sessions", list_sessions_handler)
    app.router.add_get("/api/sessions/active", active_session_handler)
    app.router.add_post("/api/sessions", create_session_handler)
    app.router.add_get("/api/sessions/{session_id}", get_session_handler)
    app.router.add_put("/api/sessions/{session_id}", update_session_handler)
    app.router.add_delete("/api/sessions/{session_id}", delete_session_handler)
    app.router.add_post("/api/sessions/{session_id}/activate", activate_session_handler)
    app.router.add_post("/api/sessions/{session_id}/end", end_session_handler)
    app.router.add_get("/api/sessions/{session_id}/summary", session_summary_handler)
    app.router.add_get("/api/sessions/{session_id}/devices/{device_id}/log", session_device_log_handler)

    # Version & Updates
    app.router.add_get("/api/version", version_handler)
    app.router.add_get("/api/update/check", update_check_handler)
    app.router.add_post("/api/update/apply", update_apply_handler)

    # Satellite firmware (USB flashing)
    app.router.add_get("/api/firmware", list_firmware_handler)
    app.router.add_post("/api/firmware/upload", upload_firmware_handler)
    app.router.add_delete("/api/firmware/{filename}", delete_firmware_handler)
    app.router.add_get("/api/firmware/ports", list_serial_ports_handler)
    app.router.add_post("/api/firmware/flash-all", flash_all_firmware_handler)

    # Diagnostics: lets someone on-site export logs/db for offline analysis once the Pi
    # is deployed and no longer reachable over SSH.
    app.router.add_get("/api/logs/export", export_logs_handler)

    # Raspberry Pi host monitoring and controlled power-off.
    app.router.add_get("/api/system/stats", system_stats_handler)
    app.router.add_post("/api/system/shutdown", system_shutdown_handler)

    app.router.add_static("/static/", STATIC_DIR, show_index=False, name="static")

    app.on_startup.append(_load_persisted_state)
    app.on_startup.append(_start_broadcaster)
    app.on_startup.append(_start_db_writer)
    # Cleanup runs in registration order: stop producers (broadcaster) before the DB writer so
    # nothing is queued after the final flush, and close the database last.
    app.on_cleanup.append(_stop_broadcaster)
    app.on_cleanup.append(_stop_db_writer)
    app.on_shutdown.append(_close_websockets)
    app.on_cleanup.append(_close_db)
    return app


def _spawn_background(app: web.Application, coro) -> asyncio.Task:
    """Run a fire-and-forget coroutine while keeping a strong reference so it can't be garbage-collected."""
    task = asyncio.create_task(coro)
    app["background_tasks"].add(task)
    task.add_done_callback(app["background_tasks"].discard)
    return task


async def _read_json_object(request: web.Request) -> dict | None:
    """Parse the request body as a JSON object; None when it is missing, malformed or not an object."""
    try:
        body = await request.json()
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    return body if isinstance(body, dict) else None


@web.middleware
async def _same_origin_middleware(request: web.Request, handler):
    """Rejects cross-site browser requests (CSRF / cross-site websocket hijacking).

    The API has no authentication and can power off the Pi or flash satellites, so any web page
    open in a browser on the same Wi-Fi must not be able to call it. Browsers always send an
    Origin header on cross-origin POST/DELETE/PUT and websocket requests.
    """
    origin = request.headers.get("Origin")
    if origin and (request.method != "GET" or request.path == "/ws"):
        if urlparse(origin).netloc != request.host:
            log.warning("Rejected cross-origin %s %s from origin %s", request.method, request.path, origin)
            return web.json_response({"error": "Origine non autorisée"}, status=403)
    return await handler(request)


@web.middleware
async def _static_no_cache_middleware(request: web.Request, handler):
    # Cache-busting ?v= strings are bumped by hand and often forgotten; revalidate via ETag instead.
    response = await handler(request)
    if request.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


@web.middleware
async def _user_action_middleware(request: web.Request, handler):
    """Records every state-changing user action (button clicks, label edits, session
    changes, etc.) to a dedicated log file so they can be reviewed after the fact.
    GETs to noisy/read-only endpoints (polling, static assets, websocket) are skipped.
    """
    path = request.path
    is_noisy = (
        request.method == "GET"
        and (path.startswith("/static/") or path == "/ws" or path == "/" or path.endswith("/log"))
    )
    response = await handler(request)
    if not is_noisy:
        user_action_log.info(
            "%s %s -> %s (from %s)", request.method, path, response.status, request.remote
        )
    return response


async def export_logs_handler(request: web.Request) -> web.StreamResponse:
    """Zips up the application/user-action logs and a consistent snapshot of the SQLite database
    so someone on-site can download and send them back for offline retesting/analysis.
    """
    logs_dir: Path = request.app["logs_dir"]
    db_path: Path = request.app["db_path"]
    snapshot_dir = tempfile.mkdtemp(prefix="ble_export_")
    try:
        snapshot_path = Path(snapshot_dir) / db_path.name
        # A raw copy of data.db would miss the WAL file; the backup API yields a coherent snapshot.
        await request.app["db"].backup_to(snapshot_path)

        def build_zip() -> bytes:
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as zf:
                if logs_dir.is_dir():
                    for log_file in sorted(logs_dir.glob("*.log*")):
                        zf.write(log_file, arcname=f"logs/{log_file.name}")
                if snapshot_path.is_file():
                    zf.write(snapshot_path, arcname=db_path.name)
            return buffer.getvalue()

        body = await asyncio.to_thread(build_zip)
    finally:
        shutil.rmtree(snapshot_dir, ignore_errors=True)

    filename = f"ble_app_logs_{time.strftime('%Y%m%d_%H%M%S')}.zip"
    return web.Response(
        body=body,
        content_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _read_meminfo() -> dict[str, int]:
    """Return Linux memory metrics in bytes from /proc/meminfo when available."""
    values: dict[str, int] = {}
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            key, value = line.split(":", maxsplit=1)
            values[key] = int(value.strip().split()[0]) * 1024
    except (FileNotFoundError, ValueError, IndexError):
        pass
    return values


def _system_stats() -> dict:
    memory = _read_meminfo()
    memory_total = memory.get("MemTotal")
    memory_available = memory.get("MemAvailable")
    if memory_total is not None and memory_available is not None:
        memory_used = memory_total - memory_available
    else:
        memory_used = None

    disk = shutil.disk_usage("/")
    cpu_cores = os.cpu_count() or 1
    try:
        load_1m = os.getloadavg()[0]
    except (AttributeError, OSError):
        load_1m = None

    uptime_seconds = None
    try:
        uptime_seconds = float(Path("/proc/uptime").read_text(encoding="utf-8").split()[0])
    except (FileNotFoundError, ValueError, IndexError):
        pass

    return {
        "hostname": platform.node(),
        "platform": platform.platform(),
        "cpu_cores": cpu_cores,
        "cpu_load_1m": load_1m,
        "cpu_load_percent": round(load_1m / cpu_cores * 100, 1) if load_1m is not None else None,
        "memory_total_bytes": memory_total,
        "memory_used_bytes": memory_used,
        "memory_available_bytes": memory_available,
        "disk_total_bytes": disk.total,
        "disk_used_bytes": disk.used,
        "disk_free_bytes": disk.free,
        "uptime_seconds": uptime_seconds,
    }


async def system_stats_handler(_request: web.Request) -> web.Response:
    return web.json_response(_system_stats())


async def system_shutdown_handler(request: web.Request) -> web.Response:
    """Schedule a host shutdown after the JSON response reaches the browser.

    The service runs as ``pi``; installation grants only this exact command through sudoers.
    """
    if platform.system() != "Linux":
        return web.json_response({"error": "L'arrêt est disponible uniquement sur le Raspberry Pi"}, status=501)
    shutdown_binary = "/sbin/shutdown" if Path("/sbin/shutdown").is_file() else shutil.which("shutdown")
    if not shutdown_binary:
        return web.json_response({"error": "Commande d'arrêt introuvable"}, status=500)

    async def shutdown_host() -> None:
        # Keep aiohttp alive briefly so its JSON acknowledgement reaches the browser first.
        await asyncio.sleep(0.5)
        try:
            result = await asyncio.to_thread(
                subprocess.run,
                ["sudo", "-n", shutdown_binary, "-h", "now"],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if result.returncode != 0:
                log.error("Raspberry Pi shutdown refused: %s", result.stderr.strip())
        except (OSError, subprocess.TimeoutExpired):
            log.exception("Unable to request Raspberry Pi shutdown")

    log.warning("Raspberry Pi shutdown requested from %s", request.remote)
    _spawn_background(request.app, shutdown_host())
    return web.json_response({"shutting_down": True})


async def _load_persisted_state(app: web.Application) -> None:
    await app["db"].end_active_sessions()
    app["active_session"] = None

    devices, logs = await app["db"].load_all()
    stored = await app["db"].load_settings()
    app["global_thresholds"].update(
        {key: float(stored[key]) for key in GLOBAL_THRESHOLD_KEYS if key in stored}
    )
    if ROTATION_ALERT_KEY in stored:
        app["global_thresholds"][ROTATION_ALERT_KEY] = bool(stored[ROTATION_ALERT_KEY])
    # No BLE link exists yet right after a (re)start: persisted "connected" flags are stale
    # (the process may have crashed/restarted mid-connection), so force everyone offline until
    # the scanner actually re-establishes a live session for each satellite.
    for summary in devices.values():
        summary["connected"] = False
        summary["state"] = "disconnected"
        summary.update({key: app["global_thresholds"][key] for key in GLOBAL_THRESHOLD_KEYS})
        # The firmware/ folder may have changed (git pull, manual copy) since the last run.
        _refresh_firmware_status(summary)
    app["devices"] = devices
    app["logs"] = {}
    for device_id, entries in logs.items():
        app["logs"][device_id] = deque(entries, maxlen=MAX_LOG_ENTRIES_PER_DEVICE)
    log.info(
        "Loaded %d device(s) from database without an active session",
        len(devices),
    )


async def _close_db(app: web.Application) -> None:
    await app["db"].close()


async def index_handler(_request: web.Request) -> web.FileResponse:
    return web.FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-store"})


async def list_devices_handler(request: web.Request) -> web.Response:
    session_id_str = request.query.get("session_id")
    active_session = request.app.get("active_session")
    
    if session_id_str:
        try:
            session_id = int(session_id_str)
            if active_session and session_id == active_session["id"]:
                return web.json_response(list(request.app["devices"].values()))
            
            summary = await request.app["db"].get_session_summary(session_id)
            return web.json_response(summary.get("players", []))
        except ValueError:
            return web.json_response({"error": "session_id invalide"}, status=400)

    return web.json_response(list(request.app["devices"].values()))


async def device_log_handler(request: web.Request) -> web.Response:
    device_id = request.match_info["device_id"]
    session_id_str = request.query.get("session_id")
    
    if session_id_str:
        try:
            session_id = int(session_id_str)
            raw_json = await request.app["db"].get_device_raw_json_logs(device_id, session_id=session_id)
            return web.Response(text=raw_json, content_type="application/json")
        except ValueError:
            return web.json_response({"error": "session_id invalide"}, status=400)

    # Active session logs: check if requesting historical or memory
    active_sess = request.app.get("active_session")
    if active_sess:
        raw_json = await request.app["db"].get_device_raw_json_logs(device_id, session_id=active_sess["id"])
        return web.Response(text=raw_json, content_type="application/json")

    log_buffer = request.app["logs"].get(device_id, deque())
    return web.json_response(list(log_buffer))


async def delete_device_handler(request: web.Request) -> web.Response:
    """Hides a satellite from the live list while retaining its match history."""
    device_id = request.match_info["device_id"]
    app = request.app
    if device_id not in app["devices"]:
        return web.json_response({"error": "Satellite inconnu"}, status=404)

    # Flush pending writes first so queued samples can't recreate the deleted satellite.
    queue = app["db_queue"]
    pending = []
    while not queue.empty():
        pending.append(queue.get_nowait())
    for entry in pending:
        if entry is None or entry[0] != device_id:
            queue.put_nowait(entry)

    await app["db"].hide_device(device_id)
    app["devices"].pop(device_id, None)
    app["logs"].pop(device_id, None)
    for key in [k for k in app["alert_active"] if k[0] == device_id]:
        app["alert_active"].pop(key, None)
    app["last_websocket_imu"].pop(device_id, None)
    app["last_persisted_imu"].pop(device_id, None)
    app["last_summary_enqueued"].pop(device_id, None)

    await _broadcast_message(
        app, {"type": "device_deleted", "device_id": device_id, "timestamp": time.time()}
    )
    return web.json_response({"success": True})


async def set_device_label_handler(request: web.Request) -> web.Response:
    device_id = request.match_info["device_id"]
    body = await _read_json_object(request)
    if body is None:
        return web.json_response({"error": "Corps JSON invalide"}, status=400)

    name = str(body.get("name", "")).strip()
    if not name:
        return web.json_response({"error": "Le nom est requis"}, status=400)
    try:
        number = int(body.get("number"))
    except (TypeError, ValueError):
        return web.json_response({"error": "Le numéro doit être un entier"}, status=400)
    if not 0 <= number <= 1000:
        return web.json_response({"error": "Le numéro doit être compris entre 0 et 1000"}, status=400)

    summary = request.app["devices"].get(device_id)
    if summary is None:
        return web.json_response({"error": "Satellite inconnu"}, status=404)
    summary["label_name"] = name
    summary["label_number"] = number

    await request.app["db"].save_device(device_id, summary)

    await _broadcast_message(
        request.app,
        {
            "type": "label",
            "device_id": device_id,
            "label_name": name,
            "label_number": number,
            "timestamp": time.time(),
        },
    )
    return web.json_response(summary)


async def get_global_thresholds_handler(request: web.Request) -> web.Response:
    return web.json_response(request.app["global_thresholds"])


async def set_global_thresholds_handler(request: web.Request) -> web.Response:
    body = await _read_json_object(request)
    if body is None:
        return web.json_response({"error": "Corps JSON invalide"}, status=400)

    limits = {"impact_threshold": (MAX_IMPACT_THRESHOLD, "g"), "rotation_threshold": (MAX_ROTATION_THRESHOLD, "deg/s")}
    updates = {}
    for key, (maximum, unit) in limits.items():
        if key not in body:
            continue
        try:
            value = float(body[key])
        except (TypeError, ValueError):
            return web.json_response({"error": "Le seuil doit être un nombre"}, status=400)
        if not 0 < value <= maximum:
            return web.json_response(
                {"error": f"Le seuil doit être compris entre 0 et {maximum:g} {unit}"}, status=400
            )
        updates[key] = value
    if ROTATION_ALERT_KEY in body:
        if not isinstance(body[ROTATION_ALERT_KEY], bool):
            return web.json_response({"error": "L'alerte rotation doit être un booléen"}, status=400)
        updates[ROTATION_ALERT_KEY] = body[ROTATION_ALERT_KEY]
    if not updates:
        return web.json_response({"error": "Aucun réglage fourni"}, status=400)

    app = request.app
    app["global_thresholds"].update(updates)
    await app["db"].save_settings(updates)

    threshold_updates = {key: value for key, value in updates.items() if key in GLOBAL_THRESHOLD_KEYS}
    rotation_disabled = updates.get(ROTATION_ALERT_KEY) is False
    for summary in app["devices"].values():
        summary.update(threshold_updates)
        if rotation_disabled:
            summary["rotation_alert"] = False
        await app["db"].save_device(summary["device_id"], summary)

    await _broadcast_message(
        app,
        {
            "type": "global_thresholds",
            "thresholds": dict(app["global_thresholds"]),
            "timestamp": time.time(),
        },
    )
    return web.json_response(app["global_thresholds"])


async def reset_device_impact_handler(request: web.Request) -> web.Response:
    device_id = request.match_info["device_id"]
    devices = request.app["devices"]
    summary = devices.get(device_id)
    if summary is None:
        return web.json_response({"error": "Satellite inconnu"}, status=404)

    summary["impact_alert"] = False
    summary.pop("impact_value", None)
    summary["rotation_alert"] = False
    summary.pop("rotation_value", None)
    await request.app["db"].save_device(device_id, summary)

    await _broadcast_message(
        request.app,
        {"type": "impact_reset", "device_id": device_id, "timestamp": time.time()},
    )
    return web.json_response(summary)


# =========================================================================
# Session Handlers (1 Session = 1 Match)
# =========================================================================

async def list_sessions_handler(request: web.Request) -> web.Response:
    sessions = await request.app["db"].list_sessions()
    return web.json_response(sessions)


async def active_session_handler(request: web.Request) -> web.Response:
    active = request.app.get("active_session")
    return web.json_response(active)


async def create_session_handler(request: web.Request) -> web.Response:
    body = await _read_json_object(request) or {}

    name = str(body.get("name", "")).strip()
    if not name:
        name = f"Match {time.strftime('%d/%m/%Y %H:%M')}"
    notes = str(body.get("notes", "")).strip()

    new_session = await request.app["db"].create_session(name=name, notes=notes, set_active=True)
    request.app["active_session"] = new_session

    # Clear active in-memory log buffer for the new session
    request.app["logs"] = {}
    for dev in request.app["devices"].values():
        dev["impact_alert"] = False
        dev.pop("impact_value", None)
        dev["rotation_alert"] = False
        dev.pop("rotation_value", None)

    await _broadcast_message(
        request.app,
        {
            "type": "session_created",
            "session": new_session,
            "timestamp": time.time(),
        },
    )
    return web.json_response(new_session, status=201)


async def get_session_handler(request: web.Request) -> web.Response:
    try:
        session_id = int(request.match_info["session_id"])
    except ValueError:
        return web.json_response({"error": "session_id invalide"}, status=400)

    session = await request.app["db"].get_session(session_id)
    if not session:
        return web.json_response({"error": "Session introuvable"}, status=404)
    return web.json_response(session)


async def update_session_handler(request: web.Request) -> web.Response:
    try:
        session_id = int(request.match_info["session_id"])
    except ValueError:
        return web.json_response({"error": "session_id invalide"}, status=400)

    body = await _read_json_object(request)
    if body is None:
        return web.json_response({"error": "Corps JSON invalide"}, status=400)

    name = body.get("name")
    notes = body.get("notes")
    if name is not None:
        name = str(name).strip()
        if not name:
            return web.json_response({"error": "Le nom est requis"}, status=400)
    if notes is not None:
        notes = str(notes).strip()
    updated = await request.app["db"].update_session(session_id, name=name, notes=notes)
    if not updated:
        return web.json_response({"error": "Session introuvable"}, status=404)

    if request.app["active_session"] and request.app["active_session"]["id"] == session_id:
        request.app["active_session"] = updated

    await _broadcast_message(
        request.app,
        {"type": "session_updated", "session": updated, "timestamp": time.time()},
    )
    return web.json_response(updated)


async def activate_session_handler(request: web.Request) -> web.Response:
    try:
        session_id = int(request.match_info["session_id"])
    except ValueError:
        return web.json_response({"error": "session_id invalide"}, status=400)

    activated = await request.app["db"].activate_session(session_id)
    if not activated:
        return web.json_response({"error": "Session introuvable"}, status=404)

    request.app["active_session"] = activated
    # Reload in-memory log buffer for the newly activated session
    _, logs = await request.app["db"].load_all(session_id=session_id)
    request.app["logs"] = {}
    for device_id, entries in logs.items():
        request.app["logs"][device_id] = deque(entries, maxlen=MAX_LOG_ENTRIES_PER_DEVICE)

    await _broadcast_message(
        request.app,
        {"type": "session_activated", "session": activated, "timestamp": time.time()},
    )
    return web.json_response(activated)


async def end_session_handler(request: web.Request) -> web.Response:
    try:
        session_id = int(request.match_info["session_id"])
    except ValueError:
        return web.json_response({"error": "session_id invalide"}, status=400)

    ended = await request.app["db"].end_session(session_id)
    if not ended:
        return web.json_response({"error": "Session introuvable"}, status=404)

    if request.app["active_session"] and request.app["active_session"]["id"] == session_id:
        request.app["active_session"] = None
        request.app["logs"] = {}

    await _broadcast_message(
        request.app,
        {"type": "session_ended", "session": ended, "timestamp": time.time()},
    )
    return web.json_response(ended)


async def delete_session_handler(request: web.Request) -> web.Response:
    try:
        session_id = int(request.match_info["session_id"])
    except ValueError:
        return web.json_response({"error": "session_id invalide"}, status=400)

    success = await request.app["db"].delete_session(session_id)
    if not success:
        return web.json_response({"error": "Session introuvable"}, status=404)

    # Refresh active session
    request.app["active_session"] = await request.app["db"].get_active_session()
    active_session = request.app["active_session"]
    _, logs = await request.app["db"].load_all(session_id=active_session["id"] if active_session else None)
    request.app["logs"] = {}
    for device_id, entries in logs.items():
        request.app["logs"][device_id] = deque(entries, maxlen=MAX_LOG_ENTRIES_PER_DEVICE)

    await _broadcast_message(
        request.app,
        {
            "type": "session_deleted",
            "session_id": session_id,
            "active_session": request.app["active_session"],
            "timestamp": time.time(),
        },
    )
    return web.json_response({"success": True, "active_session": request.app["active_session"]})


async def session_summary_handler(request: web.Request) -> web.Response:
    try:
        session_id = int(request.match_info["session_id"])
    except ValueError:
        return web.json_response({"error": "session_id invalide"}, status=400)

    summary = await request.app["db"].get_session_summary(session_id)
    if not summary:
        return web.json_response({"error": "Session introuvable"}, status=404)
    return web.json_response(summary)


async def session_device_log_handler(request: web.Request) -> web.Response:
    try:
        session_id = int(request.match_info["session_id"])
    except ValueError:
        return web.json_response({"error": "session_id invalide"}, status=400)
    device_id = request.match_info["device_id"]

    raw_json = await request.app["db"].get_device_raw_json_logs(device_id, session_id=session_id)
    return web.Response(text=raw_json, content_type="application/json")


# =========================================================================
# Version and Update Handlers
# =========================================================================

async def version_handler(_request: web.Request) -> web.Response:
    return web.json_response({"version": update.read_local_version(), "author": update.AUTHOR})


async def update_check_handler(_request: web.Request) -> web.Response:
    return web.json_response(await update.check_update())


async def update_apply_handler(_request: web.Request) -> web.Response:
    try:
        result = await update.apply_update()
    except RuntimeError as exc:
        return web.json_response({"error": str(exc)}, status=500)
    request_restart = _request.app.get("request_restart")
    if request_restart:
        # Let aiohttp flush this response before the main process closes the BLE links.
        asyncio.get_running_loop().call_later(1.0, request_restart.set)
    return web.json_response(result)


# =========================================================================
# Satellite Firmware Handlers (USB flashing)
# =========================================================================

async def list_firmware_handler(_request: web.Request) -> web.Response:
    return web.json_response(firmware.list_firmware())


async def upload_firmware_handler(request: web.Request) -> web.Response:
    reader = await request.multipart()
    field = await reader.next()
    if field is None or field.name != "file":
        return web.json_response({"error": "Fichier manquant"}, status=400)

    filename = field.filename or "firmware.zip"
    chunks: list[bytes] = []
    size = 0
    while True:
        chunk = await field.read_chunk()
        if not chunk:
            break
        size += len(chunk)
        if size > firmware.MAX_FIRMWARE_SIZE:
            return web.json_response({"error": "Fichier trop volumineux"}, status=413)
        chunks.append(chunk)
    data = b"".join(chunks)
    try:
        saved_name = firmware.save_firmware(filename, data)
    except firmware.FlashError as exc:
        return web.json_response({"error": str(exc)}, status=400)
    await _refresh_all_firmware_status(request.app)
    return web.json_response({"filename": saved_name, "size": len(data)}, status=201)


async def delete_firmware_handler(request: web.Request) -> web.Response:
    filename = request.match_info["filename"]
    if not firmware.delete_firmware(filename):
        return web.json_response({"error": "Firmware introuvable"}, status=404)
    await _refresh_all_firmware_status(request.app)
    return web.json_response({"success": True})


async def list_serial_ports_handler(_request: web.Request) -> web.Response:
    return web.json_response(firmware.list_serial_ports())


async def flash_all_firmware_handler(request: web.Request) -> web.Response:
    """Flash the selected package to every connected XIAO satellite.

    Bootloaders are entered one by one so each re-enumerated serial port remains associated
    with its original satellite. Once prepared, independent DFU transfers run concurrently.
    """
    body = await _read_json_object(request)
    if body is None:
        return web.json_response({"error": "Corps JSON invalide"}, status=400)

    filename = str(body.get("filename", "")).strip()
    if not filename:
        return web.json_response({"error": "Firmware requis"}, status=400)

    zip_path = firmware.FIRMWARE_DIR / Path(filename).name
    if not zip_path.is_file():
        return web.json_response({"error": "Firmware introuvable"}, status=404)

    ports = [port["device"] for port in firmware.list_serial_ports() if port["likely_satellite"]]
    if not ports:
        return web.json_response({"error": "Aucun satellite USB détecté"}, status=400)

    firmware_lock: asyncio.Lock = request.app["firmware_lock"]
    if firmware_lock.locked():
        return web.json_response({"error": "Une mise à jour est déjà en cours"}, status=409)
    await firmware_lock.acquire()
    app = request.app

    async def progress_cb(port: str, stage: str, message: str, percent: int | None) -> None:
        await _broadcast_message(app, {
            "type": "firmware_flash",
            "batch": True,
            "stage": stage,
            "message": message,
            "percent": percent,
            "port": port,
            "filename": filename,
            "timestamp": time.time(),
        })

    async def prepare_port(port: str) -> tuple[str, str] | None:
        try:
            bootloader_port = await firmware.prepare_flash(
                port, lambda stage, message, percent: progress_cb(port, stage, message, percent)
            )
            return port, bootloader_port
        except firmware.FlashError as exc:
            log.warning("Firmware bootloader preparation failed for %s: %s", port, exc)
            await progress_cb(port, "error", str(exc), None)
        except Exception:
            log.exception("Unexpected error preparing %s for firmware flash", port)
            await progress_cb(port, "error", "Erreur inattendue pendant la préparation", None)
        return None

    async def transfer_port(port: str, bootloader_port: str) -> None:
        try:
            await firmware.transfer_firmware(
                bootloader_port, zip_path,
                lambda stage, message, percent: progress_cb(port, stage, message, percent),
            )
        except firmware.FlashError as exc:
            log.warning("Firmware transfer failed for %s: %s", port, exc)
            await progress_cb(port, "error", str(exc), None)
        except Exception:
            log.exception("Unexpected error flashing %s", port)
            await progress_cb(port, "error", "Erreur inattendue pendant la mise à jour", None)

    async def run_flash_all() -> None:
        try:
            prepared = []
            for port in ports:
                result = await prepare_port(port)
                if result is not None:
                    prepared.append(result)
            await asyncio.gather(*(transfer_port(port, bootloader_port) for port, bootloader_port in prepared))
        finally:
            firmware_lock.release()

    _spawn_background(app, run_flash_all())
    return web.json_response({"started": True, "ports": ports}, status=202)


async def websocket_handler(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse(heartbeat=20)
    await ws.prepare(request)
    request.app["websockets"].add(ws)
    log.info("Client connected (%d total)", len(request.app["websockets"]))
    try:
        async for msg in ws:
            if msg.type == WSMsgType.ERROR:
                log.warning("Websocket error: %s", ws.exception())
    finally:
        request.app["websockets"].discard(ws)
        log.info("Client disconnected (%d total)", len(request.app["websockets"]))
    return ws


def _update_state(app: web.Application, item: dict) -> list[dict]:
    """Apply an incoming message to cached state and return any threshold alert events."""
    device_id = item.get("device_id")
    if not device_id:
        return []

    devices = app["devices"]
    summary = devices.setdefault(
        device_id,
        {"device_id": device_id, "device_name": item.get("device_name", device_id), "connected": False, "state": "disconnected"},
    )
    if item.get("device_name"):
        summary["device_name"] = item["device_name"]
    is_historical = bool(item.get("historical"))
    # Backfilled samples carry the timestamp of when they were recorded, not now:
    # don't let them make an actively-connected device look stale (or vice versa).
    if not is_historical:
        summary["last_update"] = item.get("timestamp")
    for key in GLOBAL_THRESHOLD_KEYS:
        summary.setdefault(key, app["global_thresholds"][key])

    # Attach the current session_id to the incoming item. A replayed sample recorded before the
    # active session started belongs to no session of this run: tag it None so it isn't stored in it.
    active_session = app.get("active_session")
    if active_session:
        recorded_before_session = is_historical and (item.get("timestamp") or 0) < active_session["start_time"]
        item["session_id"] = None if recorded_before_session else active_session["id"]

    alert_events = []
    msg_type = item["type"]
    if msg_type == "status":
        summary["connected"] = item["connected"]
        # BLE lifecycle detail: advertising -> connecting -> connected -> subscribed (streaming),
        # falls back to "connected"/"disconnected" for satellites/clients that don't send it.
        summary["state"] = item.get("state") or ("connected" if item["connected"] else "disconnected")
        if not item["connected"]:
            summary["backfilling"] = False
            summary["pending_samples"] = 0
            summary["sync_total"] = 0
            summary["sync_progress"] = 1.0
    elif msg_type == "imu":
        # Keep the "live now" reading untouched when replaying an old, buffered sample.
        if not is_historical:
            summary.update({k: item[k] for k in ("aX", "aY", "aZ", "gX", "gY", "gZ", "temp")})
            if "rssi" in item:
                summary["rssi"] = item["rssi"]
        magnitude = math.sqrt(item["aX"] ** 2 + item["aY"] ** 2 + item["aZ"] ** 2)
        # Live samples keep a latched alert that is refreshed on each new impact (threshold re-crossed)
        # and on a higher peak within one. Replayed samples are tracked on their own edge detector and
        # never touch the live alert state, since they describe the past.
        above = magnitude >= summary["impact_threshold"]
        impact_key = (device_id, "impact", "hist") if is_historical else (device_id, "impact")
        was_above = app["alert_active"].get(impact_key, False)
        app["alert_active"][impact_key] = above
        if is_historical:
            fire_impact = above and not was_above
        else:
            fire_impact = above and (
                not summary.get("impact_alert") or not was_above or magnitude > summary.get("impact_value", 0)
            )
            if fire_impact:
                summary["impact_alert"] = True
                summary["impact_value"] = magnitude
        if fire_impact:
            alert_events.append({
                "type": "impact",
                "device_id": device_id,
                "session_id": item.get("session_id"),
                "impact_value": magnitude,
                "impact_threshold": summary["impact_threshold"],
                "timestamp": item.get("timestamp", time.time()),
                "historical": is_historical,
            })
        rotation_magnitude = math.sqrt(item["gX"] ** 2 + item["gY"] ** 2 + item["gZ"] ** 2)
        rotation_alert_enabled = app["global_thresholds"][ROTATION_ALERT_KEY]
        rotation_above = rotation_alert_enabled and rotation_magnitude >= summary["rotation_threshold"]
        rotation_key = (device_id, "rotation", "hist") if is_historical else (device_id, "rotation")
        rotation_was_above = app["alert_active"].get(rotation_key, False)
        app["alert_active"][rotation_key] = rotation_above
        if is_historical:
            fire_rotation = rotation_above and not rotation_was_above
        else:
            fire_rotation = rotation_above and (
                not summary.get("rotation_alert")
                or not rotation_was_above
                or rotation_magnitude > summary.get("rotation_value", 0)
            )
            if fire_rotation:
                summary["rotation_alert"] = True
                summary["rotation_value"] = rotation_magnitude
        if fire_rotation:
            alert_events.append({
                "type": "rotation",
                "device_id": device_id,
                "session_id": item.get("session_id"),
                "rotation_value": rotation_magnitude,
                "rotation_threshold": summary["rotation_threshold"],
                "timestamp": item.get("timestamp", time.time()),
                "historical": is_historical,
            })
    elif msg_type == "battery":
        if not is_historical:
            if "voltage" in item:
                summary["battery_voltage"] = item["voltage"]
            if "percentage" in item:
                summary["battery_percentage"] = item["percentage"]
            if "charging" in item:
                summary["battery_charging"] = item["charging"]
    elif msg_type == "rssi":
        summary["rssi"] = item["rssi"]
    elif msg_type == "sync_status":
        # Progress of the satellite replaying data it buffered while disconnected.
        pending = item.get("pending_imu", 0) + item.get("pending_battery", 0)
        is_backfilling = bool(item.get("backfilling", False))
        if is_backfilling and (not summary.get("backfilling") or pending > summary.get("sync_total", 0)):
            summary["sync_total"] = pending
        summary["backfilling"] = is_backfilling
        summary["pending_samples"] = pending
        summary["sync_progress"] = (
            max(0.0, min(1.0, 1.0 - pending / summary["sync_total"]))
            if summary.get("sync_total")
            else 1.0
        )
    elif msg_type == "firmware_version":
        summary["firmware_version"] = item.get("version")
        _refresh_firmware_status(summary)

    log_buffer = app["logs"].setdefault(device_id, deque(maxlen=MAX_LOG_ENTRIES_PER_DEVICE))
    log_buffer.append(item)
    log_buffer.extend(alert_events)
    return alert_events


def _refresh_firmware_status(summary: dict) -> None:
    """Compares a device's last-reported firmware version against what's available in the
    firmware/ folder, so the dashboard can flag when a newer USB-flashable build exists.
    """
    latest = firmware.latest_firmware()
    latest_version = latest["version"] if latest else None
    summary["latest_firmware_version"] = latest_version
    summary["firmware_update_available"] = firmware.is_newer(summary.get("firmware_version"), latest_version)


async def _refresh_all_firmware_status(app: web.Application) -> None:
    """Re-evaluates firmware_update_available for every known device (e.g. after a new firmware
    package is uploaded/deleted) and persists + broadcasts the change.
    """
    for device_id, summary in app["devices"].items():
        _refresh_firmware_status(summary)
        await app["db"].save_device(device_id, summary)
        await _broadcast_message(
            app,
            {
                "type": "firmware_status",
                "device_id": device_id,
                "latest_firmware_version": summary.get("latest_firmware_version"),
                "firmware_update_available": summary.get("firmware_update_available", False),
                "timestamp": time.time(),
            },
        )


SUMMARY_SAVE_INTERVAL_S = 2.0
DB_WRITE_RETRIES = 3


def _persist_state(app: web.Application, device_id: str, item: dict) -> None:
    # Replayed samples may carry an explicit session (or None when recorded before the active one).
    if "session_id" in item:
        session_id = item["session_id"]
    else:
        active_session = app.get("active_session")
        session_id = active_session["id"] if active_session else None

    # The device summary is a large JSON blob: persist it on every control/alert message but
    # at most every SUMMARY_SAVE_INTERVAL_S for high-rate IMU samples.
    summary_copy = None
    now = time.monotonic()
    last_saved = app["last_summary_enqueued"]
    if item.get("type") != "imu" or now - last_saved.get(device_id, 0.0) >= SUMMARY_SAVE_INTERVAL_S:
        last_saved[device_id] = now
        summary_copy = dict(app["devices"].get(device_id, {}))
    app["db_queue"].put_nowait((device_id, summary_copy, item, session_id))


async def _write_batch(db: Database, devices: dict[str, dict], logs: list) -> None:
    for attempt in range(1, DB_WRITE_RETRIES + 1):
        try:
            for dev_id, summary in devices.items():
                await db.save_device(dev_id, summary)
            if logs:
                await db.append_logs_batch(logs)
            return
        except Exception:
            log.exception("Error in database batch writer (attempt %d/%d)", attempt, DB_WRITE_RETRIES)
            await asyncio.sleep(0.5 * attempt)
    log.error("Dropping a batch of %d log entries after repeated database errors", len(logs))


async def _db_batch_writer(app: web.Application) -> None:
    """Efficient background worker that batches incoming device summaries and logs into SQLite.

    A ``None`` entry in the queue is the shutdown sentinel: everything queued before it is flushed.
    """
    db: Database = app["db"]
    queue: asyncio.Queue = app["db_queue"]
    stopping = False

    while not stopping:
        try:
            first_item = await queue.get()
            if first_item is None:
                return
            batch = [first_item]

            # Drain up to 200 items or 50ms timeout
            start_drain = time.monotonic()
            while len(batch) < 200 and (time.monotonic() - start_drain) < 0.05:
                try:
                    item = queue.get_nowait()
                except asyncio.QueueEmpty:
                    break
                if item is None:
                    stopping = True
                    break
                batch.append(item)

            # Keep only the latest summary of each device
            devices_to_save: dict[str, dict] = {}
            logs_to_append: list[tuple[str, dict, int | None]] = []
            for dev_id, summary, payload, sess_id in batch:
                if summary:
                    devices_to_save[dev_id] = summary
                logs_to_append.append((dev_id, payload, sess_id))

            await _write_batch(db, devices_to_save, logs_to_append)

            # Small yield to let event loop handle network/websocket packets
            await asyncio.sleep(0.01)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("Unexpected error in DB writer loop")
            await asyncio.sleep(0.1)


async def _start_db_writer(app: web.Application) -> None:
    app["db_writer_task"] = asyncio.create_task(_db_batch_writer(app))


async def _stop_db_writer(app: web.Application) -> None:
    task = app.get("db_writer_task")
    if not task:
        return
    app["db_queue"].put_nowait(None)
    try:
        await asyncio.wait_for(task, timeout=15)
    except asyncio.TimeoutError:
        log.warning("Database writer did not flush in time; cancelling it")
    except asyncio.CancelledError:
        pass


async def _broadcast_message(app: web.Application, item: dict) -> None:
    message = json.dumps(item)
    dead = []
    for ws in list(app["websockets"]):
        if ws.closed:
            dead.append(ws)
            continue
        try:
            await ws.send_str(message)
        except Exception:
            dead.append(ws)
    for ws in dead:
        app["websockets"].discard(ws)


async def _broadcast_loop(app: web.Application) -> None:
    queue: "asyncio.Queue[dict]" = app["data_queue"]
    while True:
        item = await queue.get()
        try:
            await _process_item(app, item)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("Failed to process BLE item %s", item.get("type"))


async def _process_item(app: web.Application, item: dict) -> None:
    alert_events = _update_state(app, item)
    device_id = item.get("device_id")
    if device_id:
        # Never thin out a sample that crossed a threshold: peaks must survive in the history.
        is_peak = item.get("type") == "imu" and _crosses_threshold(app, device_id, item)
        if is_peak or _should_emit_imu(app["last_persisted_imu"], item, app["persistence_imu_interval_s"]):
            _persist_state(app, device_id, item)
    broadcast_item = item
    if item.get("type") == "firmware_version" and device_id:
        summary = app["devices"].get(device_id, {})
        broadcast_item = {
            **item,
            "latest_firmware_version": summary.get("latest_firmware_version"),
            "firmware_update_available": summary.get("firmware_update_available", False),
        }
    if _should_emit_imu(app["last_websocket_imu"], item, app["websocket_imu_interval_s"]):
        await _broadcast_message(app, broadcast_item)
    for alert_event in alert_events:
        if device_id:
            _persist_state(app, device_id, alert_event)
        await _broadcast_message(app, alert_event)


def _crosses_threshold(app: web.Application, device_id: str, item: dict) -> bool:
    summary = app["devices"].get(device_id)
    if not summary:
        return False
    magnitude = math.sqrt(item["aX"] ** 2 + item["aY"] ** 2 + item["aZ"] ** 2)
    return magnitude >= summary.get("impact_threshold", DEFAULT_IMPACT_THRESHOLD)


# Samples arrive with some jitter: a strict "< interval" test turns a 100 ms stream with a 200 ms
# interval into 300 ms. Accept samples slightly earlier than the nominal interval.
SAMPLING_TOLERANCE = 0.9


def _should_emit_imu(last_emit: dict[str, float], item: dict, interval_s: float) -> bool:
    """Always pass control/events; sample only high-rate live IMU telemetry per device."""
    if item.get("type") != "imu" or item.get("historical"):
        return True
    device_id = item.get("device_id")
    if not device_id:
        return True
    now = time.monotonic()
    if now - last_emit.get(device_id, 0.0) < interval_s * SAMPLING_TOLERANCE:
        return False
    last_emit[device_id] = now
    return True


async def _start_broadcaster(app: web.Application) -> None:
    app["broadcaster_task"] = asyncio.create_task(_broadcast_loop(app))


async def _stop_broadcaster(app: web.Application) -> None:
    task: asyncio.Task = app["broadcaster_task"]
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass


async def _close_websockets(app: web.Application) -> None:
    for ws in set(app["websockets"]):
        await ws.close(code=1001, message=b"Server shutdown")
