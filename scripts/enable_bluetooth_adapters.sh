#!/usr/bin/env bash
# Unblock and enable every Bluetooth controller currently detected by BlueZ.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root." >&2
  exit 1
fi

rfkill unblock bluetooth || true

# BlueZ opens LE links with its own defaults (30-50 ms interval, 4.2 s supervision timeout),
# so a lost satellite is only detected after 4.2 s. Align them with the firmware's preferred
# parameters (IMU_Capture/Ble.cpp): links come up faster and drops are noticed within 2 s.
# GKeyFile merges duplicate [LE] groups, so a managed block appended to main.conf is enough.
BLUEZ_CONF=/etc/bluetooth/main.conf
BLOCK_BEGIN="# >>> ble-central LE parameters >>>"
BLOCK_END="# <<< ble-central LE parameters <<<"
if [ -f "$BLUEZ_CONF" ]; then
  desired_block="$(cat <<EOF
$BLOCK_BEGIN
[LE]
# Units of 1.25 ms: 15-30 ms connection interval.
MinConnectionInterval=12
MaxConnectionInterval=24
ConnectionLatency=0
# Units of 10 ms: 2 s supervision timeout.
ConnectionSupervisionTimeout=200
$BLOCK_END
EOF
)"
  current_block="$(sed -n "/^${BLOCK_BEGIN}\$/,/^${BLOCK_END}\$/p" "$BLUEZ_CONF")"
  if [ "$current_block" != "$desired_block" ]; then
    echo "==> Applying BlueZ LE connection parameters to ${BLUEZ_CONF}..."
    sed -i "/^${BLOCK_BEGIN}\$/,/^${BLOCK_END}\$/d" "$BLUEZ_CONF"
    printf '\n%s\n' "$desired_block" >> "$BLUEZ_CONF"
    systemctl restart bluetooth || true
    sleep 2
  fi
fi

shopt -s nullglob
for controller_path in /sys/class/bluetooth/hci*; do
  controller="${controller_path##*/}"
  echo "==> Enabling Bluetooth controller ${controller}..."
  hciconfig "$controller" up || true
done