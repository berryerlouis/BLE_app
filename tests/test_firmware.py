import io
import zipfile

import pytest

from ble_central import firmware


def test_parse_version_and_comparison():
    assert firmware.parse_version("IMU_Capture-1.2.0.zip") == (1, 2, 0)
    assert firmware.parse_version("firmware.zip") is None
    assert firmware.is_newer("1.2.0", "1.10.0")
    assert not firmware.is_newer("1.2.0", "1.2.0")
    assert not firmware.is_newer(None, "1.2.0")


def test_save_firmware_validates_the_archive(tmp_path, monkeypatch):
    monkeypatch.setattr(firmware, "FIRMWARE_DIR", tmp_path)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zf:
        zf.writestr("manifest.json", "{}")

    assert firmware.save_firmware("../evil/IMU-1.0.0.zip", buffer.getvalue()) == "IMU-1.0.0.zip"
    assert (tmp_path / "IMU-1.0.0.zip").is_file()

    with pytest.raises(firmware.FlashError):
        firmware.save_firmware("IMU-1.0.1.zip", b"not a zip")
    with pytest.raises(firmware.FlashError):
        firmware.save_firmware("IMU-1.0.1.bin", buffer.getvalue())
