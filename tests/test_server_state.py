import asyncio

import pytest
from aiohttp.test_utils import TestClient, TestServer

from ble_central import server
from ble_central.db import Database


@pytest.fixture
def app(tmp_path):
    application = server.create_app(asyncio.Queue(), db_path=tmp_path / "test.db", logs_dir=tmp_path / "logs")
    application["active_session"] = {"id": 7, "start_time": 1000.0}
    yield application
    application["db"]._conn.close()


def imu(accel_z, timestamp=2000.0, **extra):
    return {
        "type": "imu", "device_id": "AA", "timestamp": timestamp,
        "aX": 0.0, "aY": 0.0, "aZ": accel_z, "gX": 0.0, "gY": 0.0, "gZ": 0.0, "temp": 20.0,
        **extra,
    }


def test_live_impact_latches_alert_and_refreshes_on_higher_peak(app):
    assert server._update_state(app, imu(1.0)) == []
    first = server._update_state(app, imu(9.0))
    assert [e["type"] for e in first] == ["impact"]
    assert app["devices"]["AA"]["impact_alert"] is True
    assert server._update_state(app, imu(9.0)) == []  # same plateau, no new event
    assert len(server._update_state(app, imu(12.0))) == 1  # higher peak refreshes


def test_replayed_impact_does_not_touch_live_alert_state(app):
    events = server._update_state(app, imu(10.0, historical=True))
    assert events and events[0]["historical"] is True
    assert not app["devices"]["AA"].get("impact_alert")


def test_replayed_sample_before_session_start_is_not_attributed_to_it(app):
    old = imu(1.0, timestamp=500.0, historical=True)
    server._update_state(app, old)
    assert old["session_id"] is None
    server._persist_state(app, "AA", old)
    assert app["db_queue"].get_nowait()[3] is None

    recent = imu(1.0, timestamp=1500.0, historical=True)
    server._update_state(app, recent)
    assert recent["session_id"] == 7


def test_imu_summary_is_not_saved_for_every_sample(app):
    server._update_state(app, imu(1.0))
    for _ in range(3):
        server._persist_state(app, "AA", imu(1.0))
    summaries = [app["db_queue"].get_nowait()[1] for _ in range(3)]
    assert summaries[0] is not None and summaries[1:] == [None, None]


def test_threshold_crossing_samples_are_detected(app):
    server._update_state(app, imu(1.0))
    assert not server._crosses_threshold(app, "AA", imu(1.0))
    assert server._crosses_threshold(app, "AA", imu(9.0))


def test_should_emit_imu_tolerates_jitter():
    last = {}
    assert server._should_emit_imu(last, imu(1.0), 0.2)
    last["AA"] -= 0.19  # the previous accepted sample is 190 ms old
    assert server._should_emit_imu(last, imu(1.0), 0.2)
    assert not server._should_emit_imu(last, imu(1.0), 0.2)


def test_latest_logs_are_kept_when_the_limit_is_exceeded(tmp_path):
    async def scenario():
        db = Database(tmp_path / "limit.db")
        session = await db.create_session("m")
        await db.append_logs_batch([("AA", {"type": "imu", "n": n}, session["id"]) for n in range(10)])
        logs = await db.get_device_logs("AA", session["id"], limit=3)
        await db.close()
        return [entry["n"] for entry in logs]

    assert asyncio.run(scenario()) == [7, 8, 9]


def test_cross_origin_posts_are_rejected(tmp_path):
    async def scenario():
        application = server.create_app(
            asyncio.Queue(), db_path=tmp_path / "web.db", logs_dir=tmp_path / "logs"
        )
        async with TestClient(TestServer(application)) as client:
            evil = await client.post("/api/system/shutdown", headers={"Origin": "http://evil.example"})
            assert evil.status == 403
            origin = f"http://{client.server.host}:{client.server.port}"
            ok = await client.post("/api/sessions", json={"name": "Match"}, headers={"Origin": origin})
            assert ok.status == 201
            export = await client.get("/api/logs/export")
            assert export.status == 200 and export.content_type == "application/zip"

    asyncio.run(scenario())
