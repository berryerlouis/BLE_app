import asyncio
from types import SimpleNamespace

import pytest
from bleak.exc import BleakError

from ble_central import ble_client


@pytest.mark.parametrize("legacy_backend", [True, False])
@pytest.mark.parametrize("preferred_available", [True, False])
def test_scan_selects_configured_radio_and_falls_back(monkeypatch, legacy_backend, preferred_available):
    async def run():
        manager = ble_client.DeviceManager(
            {
                "device_name": "IMU Satellite",
                "imu_service_uuid": "test-service",
                "adapter": "hci1",
                "fallback_adapter": "hci0",
            },
            asyncio.Queue(),
        )
        attempted = []
        stopped = []

        class Scanner:
            def __init__(self, **options):
                self.adapter = options.get("adapter") if legacy_backend else options["bluez"].get("adapter")

            async def start(self):
                attempted.append(self.adapter)
                if self.adapter == "hci1" and not preferred_available:
                    raise BleakError("adapter unavailable")
                manager.stop()

            async def stop(self):
                stopped.append(self.adapter)

        monkeypatch.setattr(ble_client.sys, "platform", "linux")
        monkeypatch.setattr(ble_client, "BleakScanner", Scanner)
        await manager.run_forever()

        assert attempted == (["hci1"] if preferred_available else ["hci1", "hci0"])
        assert stopped == [attempted[-1]]

    asyncio.run(run())


@pytest.mark.parametrize("failed", [True, False])
def test_reconnect_waits_for_fresh_device_even_after_rediscovery_timeout(monkeypatch, failed):
    async def run():
        manager = ble_client.DeviceManager(
            {"reconnect_delay_s": 1, "rediscover_timeout_s": 2}, asyncio.Queue(),
        )
        old = SimpleNamespace(address="AA:BB")
        fresh = SimpleNamespace(address="AA:BB")
        connected = []
        waits = []

        async def connect(device, name):
            connected.append(device)
            if len(connected) == 1 and failed:
                raise BleakError("device 'dev_AA_BB' not found")
            if len(connected) == 2:
                manager.stop()

        async def rediscover(address, timeout):
            waits.append(address)
            if len(waits) < 3:
                return False
            manager._devices[address] = fresh
            return True

        async def sleep(delay):
            pass

        monkeypatch.setattr(ble_client.sys, "platform", "linux")
        monkeypatch.setattr(manager, "_connect_and_stream", connect)
        monkeypatch.setattr(manager, "_wait_for_advertisement", rediscover)
        monkeypatch.setattr(manager, "_sleep", sleep)
        await manager._run_session(old, "satellite")
        assert len(connected) == 2
        assert connected[0] is old
        assert connected[1] is fresh
        assert len(waits) == 3

    asyncio.run(run())


@pytest.mark.parametrize("stalled_optional", [None, "level", "firmware"])
def test_gatt_setup_is_sequential_and_sync_precedes_optional_reads(monkeypatch, caplog, stalled_optional):
    async def run():
        config = {
            "imu_data_char_uuid": "imu",
            "battery_data_char_uuid": "battery",
            "battery_level_char_uuid": "level",
            "imu_history_char_uuid": "imu-history",
            "battery_history_char_uuid": "battery-history",
            "sync_status_char_uuid": "sync-status",
            "time_sync_char_uuid": "time",
            "firmware_version_char_uuid": "firmware",
            "gatt_setup_timeout_s": 0.05,
        }
        manager = ble_client.DeviceManager(config, asyncio.Queue())
        calls = []

        class Client:
            is_connected = False
            busy = False

            def __init__(self, *args, **kwargs):
                pass

            async def connect(self, **kwargs):
                self.is_connected = True

            async def start_notify(self, uuid, handler):
                assert not self.busy, "GATT setup must not overlap on one link"
                self.busy = True
                try:
                    await asyncio.sleep(0)
                    calls.append(uuid)
                    if uuid == stalled_optional:
                        await asyncio.Event().wait()
                finally:
                    self.busy = False

            async def write_gatt_char(self, uuid, payload, response):
                calls.append(uuid)

            async def read_gatt_char(self, uuid):
                assert manager._link_state["AA:BB"] == "subscribed"
                calls.append(uuid)
                manager.stop()
                if uuid == stalled_optional:
                    await asyncio.Event().wait()
                return b"1.0"

            async def disconnect(self):
                self.is_connected = False

        monkeypatch.setattr(ble_client.sys, "platform", "linux")
        monkeypatch.setattr(ble_client, "BleakClient", Client)
        await manager._connect_and_stream(SimpleNamespace(address="AA:BB"), "satellite")
        assert calls == [
            "imu", "battery", "imu-history", "battery-history",
            "sync-status", "time", "level", "firmware",
        ]
        if stalled_optional:
            assert "timed out" in caplog.text

    asyncio.run(run())


def test_cancelling_manager_cleans_up_sessions(monkeypatch):
    async def run():
        manager = ble_client.DeviceManager({}, asyncio.Queue())
        session_started = asyncio.Event()
        session_stopped = asyncio.Event()

        async def session():
            session_started.set()
            try:
                await asyncio.Event().wait()
            finally:
                manager._sessions.pop("satellite")
                session_stopped.set()

        async def scan():
            manager._sessions["satellite"] = asyncio.create_task(session())
            await asyncio.Event().wait()

        monkeypatch.setattr(manager, "_scan_forever", scan)
        task = asyncio.create_task(manager.run_forever())
        await session_started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert session_stopped.is_set()
        assert not manager._sessions

    asyncio.run(run())
