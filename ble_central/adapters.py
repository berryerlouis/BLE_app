"""Hot-plug adapter selection for the Raspberry Pi."""
from __future__ import annotations

import asyncio
import logging
import re
from pathlib import Path

from .ble_client import DeviceManager

log = logging.getLogger("ble_central")


def available_adapters(
    config: dict, root: Path = Path("/sys/class/bluetooth"), excluded: tuple[str, ...] = (),
) -> tuple[str, ...]:
    """Prefer all USB controllers; use one internal controller only without USB."""
    controllers = sorted(
        (path for path in root.glob("hci*") if re.fullmatch(r"hci\d+", path.name) and path.name not in excluded),
        key=lambda path: int(path.name[3:]),
    )
    usb = tuple(
        path.name for path in controllers
        if any(re.fullmatch(r"usb\d+", part) for part in path.resolve().parts)
    )
    if usb:
        return usb
    names = [path.name for path in controllers]
    fallback = config.get("fallback_adapter")
    return (fallback,) if fallback in names else tuple(names[:1])


class AdapterSupervisor:
    """Rebuild the connection pools when USB controllers appear or disappear."""

    def __init__(self, config: dict, data_queue: asyncio.Queue):
        self._cfg = config
        self._queue = data_queue
        self._stop = asyncio.Event()
        self._managers: list[DeviceManager] = []
        self._tasks: list[asyncio.Task] = []

    def stop(self) -> None:
        self._stop.set()
        for manager in self._managers:
            manager.stop()

    async def _power_on(self, adapter: str) -> bool:
        # busctl ships with systemd on Raspberry Pi OS. BlueZ applies its normal
        # D-Bus permissions; the web application does not need to run as root.
        process = await asyncio.create_subprocess_exec(
            "busctl", "--system", "--timeout=3", "set-property",
            "org.bluez", f"/org/bluez/{adapter}", "org.bluez.Adapter1",
            "Powered", "b", "true",
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            _, stderr = await process.communicate()
        except asyncio.CancelledError:
            if process.returncode is None:
                process.kill()
            await process.wait()
            raise
        if process.returncode:
            log.warning("Unable to power on BLE adapter %s: %s", adapter, stderr.decode(errors="replace").strip())
            return False
        return True

    async def _stop_pools(self) -> None:
        for manager in self._managers:
            manager.stop()
        for task in self._tasks:
            task.cancel()
        results = await asyncio.gather(*self._tasks, return_exceptions=True)
        self._managers.clear()
        self._tasks.clear()
        for result in results:
            if isinstance(result, Exception):
                raise result

    async def run_forever(self) -> None:
        active: tuple[str, ...] = ()
        log.info("Watching BLE adapters for hot-plug changes; USB dongles take priority")
        try:
            while not self._stop.is_set():
                for task in self._tasks:
                    if task.done():
                        await task
                        raise RuntimeError("A BLE adapter manager stopped unexpectedly")
                desired = available_adapters(self._cfg)
                if desired != active:
                    ready = tuple([adapter for adapter in desired if await self._power_on(adapter)])
                    if desired and not ready:
                        fallback = available_adapters(self._cfg, excluded=desired)
                        ready = tuple([adapter for adapter in fallback if await self._power_on(adapter)])
                    if ready != active:
                        log.info("BLE adapters changed: %s -> %s; migrating satellite connections", active, ready)
                        await self._stop_pools()
                        if self._stop.is_set():
                            break
                        for index, adapter in enumerate(ready):
                            manager = DeviceManager(
                                {
                                    **self._cfg,
                                    "adapter": adapter,
                                    "fallback_adapter": None,
                                    "adapter_index": index,
                                    "adapter_count": len(ready),
                                },
                                self._queue,
                            )
                            self._managers.append(manager)
                            self._tasks.append(asyncio.create_task(manager.run_forever()))
                        active = ready
                try:
                    await asyncio.wait_for(self._stop.wait(), timeout=2)
                except asyncio.TimeoutError:
                    pass
        finally:
            await self._stop_pools()
