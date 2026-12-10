import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from ble_central import adapters


def test_usb_priority_multiple_dongles_and_internal_fallback(tmp_path, monkeypatch):
    for name in ("hci0", "hci2", "hci10"):
        (tmp_path / name).mkdir()
    resolve = Path.resolve

    def device_path(path, *args, **kwargs):
        if path.parent == tmp_path and path.name != "hci0":
            return tmp_path / "usb1" / path.name
        return resolve(path, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", device_path)
    config = {"fallback_adapter": "hci0"}
    assert adapters.available_adapters(config, tmp_path) == ("hci2", "hci10")
    assert adapters.available_adapters(config, tmp_path, excluded=("hci2", "hci10")) == ("hci0",)
    (tmp_path / "hci2").rmdir()
    assert adapters.available_adapters(config, tmp_path) == ("hci10",)
    (tmp_path / "hci10").rmdir()
    assert adapters.available_adapters(config, tmp_path) == ("hci0",)
    (tmp_path / "hci0").rmdir()
    assert adapters.available_adapters(config, tmp_path) == ()


@pytest.mark.parametrize("usb_powered", [True, False])
def test_hotplug_migrates_pools_and_preserves_fallback_on_power_failure(monkeypatch, usb_powered):
    async def run():
        supervisor = adapters.AdapterSupervisor({}, asyncio.Queue())
        topology = iter([("hci0",), ("hci1", "hci2"), ("hci2",), ("hci0",)])
        live = set()
        generations = []
        powered = []
        polls = 0
        wait_for = asyncio.wait_for

        async def fast_wait(awaitable, timeout):
            return await wait_for(awaitable, timeout=min(timeout, 0.001))

        def discover(config, excluded=()):
            nonlocal polls
            if excluded:
                return ("hci0",)
            polls += 1
            if polls == 5:
                supervisor.stop()
                return ("hci0",)
            return next(topology)

        async def power_on(adapter):
            powered.append(adapter)
            return usb_powered or adapter == "hci0"

        class Manager:
            def __init__(self, config, queue):
                self.config = config
                assert queue is supervisor._queue

            def stop(self):
                pass

            async def run_forever(self):
                name = self.config["adapter"]
                assert self.config["fallback_adapter"] is None
                live.add(name)
                generations.append((name, self.config["adapter_index"], self.config["adapter_count"], set(live)))
                try:
                    await asyncio.Event().wait()
                finally:
                    live.remove(name)

        monkeypatch.setattr(adapters, "available_adapters", discover)
        monkeypatch.setattr(adapters, "DeviceManager", Manager)
        monkeypatch.setattr(supervisor, "_power_on", power_on)
        monkeypatch.setattr(adapters.asyncio, "wait_for", fast_wait)
        await supervisor.run_forever()

        if usb_powered:
            assert [(name, index, count) for name, index, count, _ in generations] == [
                ("hci0", 0, 1), ("hci1", 0, 2), ("hci2", 1, 2),
                ("hci2", 0, 1), ("hci0", 0, 1),
            ]
            assert generations[1][3] == {"hci1"}
            assert generations[3][3] == {"hci2"}
        else:
            assert [(name, count) for name, _, count, _ in generations] == [("hci0", 1)]
        assert "hci1" in powered and "hci2" in powered
        assert not live
        assert not supervisor._tasks

    asyncio.run(run())


@pytest.mark.parametrize("returncode", [0, 1])
def test_power_on_reports_bluez_failure(monkeypatch, caplog, returncode):
    async def run():
        supervisor = adapters.AdapterSupervisor({}, asyncio.Queue())
        process = AsyncMock()
        process.returncode = returncode
        process.communicate.return_value = (None, b"Access denied" if returncode else b"")
        command = AsyncMock(return_value=process)
        monkeypatch.setattr(adapters.asyncio, "create_subprocess_exec", command)

        assert await supervisor._power_on("hci2") is (returncode == 0)
        assert "/org/bluez/hci2" in command.call_args.args
        if returncode:
            assert "Access denied" in caplog.text

    asyncio.run(run())
