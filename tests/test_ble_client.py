import asyncio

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
