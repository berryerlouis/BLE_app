import struct

from ble_central.models import BatteryData, ImuData, ImuHistorySample


def test_imu_current_layout_reports_rssi():
    payload = struct.pack("<7fh2x", 0.0, 0.0, 1.0, 10.0, 0.0, 0.0, 25.0, -60)
    imu = ImuData.from_bytes(payload)
    assert imu.aZ == 1.0
    assert imu.rssi == -60


def test_imu_legacy_layout_has_no_rssi():
    payload = struct.pack("<7f", 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 25.0)
    assert "rssi" not in ImuData.from_bytes(payload).to_dict()


def test_imu_history_sample_uses_recorded_timestamp():
    payload = struct.pack("<Q7fh2x", 1_700_000_000_000, 0, 0, 1, 0, 0, 0, 20, 0)
    item = ImuHistorySample.from_bytes(payload).to_dict()
    assert item["historical"] is True
    assert item["timestamp"] == 1_700_000_000.0
    assert "rssi" not in item


def test_battery_out_of_range_voltage_is_zeroed():
    battery = BatteryData.from_bytes(struct.pack("<fB3xI", 9.0, 80, 0))
    assert (battery.voltage, battery.percentage) == (0.0, 0)


def test_battery_compact_layout():
    battery = BatteryData.from_bytes(struct.pack("<fB", 3.9, 70))
    assert battery.percentage == 70
    assert battery.charging is False
