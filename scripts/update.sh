#!/usr/bin/env bash
# Pulls the latest code from berryerlouis/BLE_app (main branch) and restarts the app.
# Can be run manually, from a cron job, or is triggered by the "Update" button in the dashboard
# (via POST /api/update/apply, which does the same git reset + pip install + restart).
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BRANCH="main"
SERVICE_NAME="ble-central"

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root (sudo ./scripts/update.sh)." >&2
  exit 1
fi

cd "$APP_DIR"

# Run git/pip as the repository owner: as root they would leave root-owned files in .git and
# the venv, which breaks the in-app updater (running as that user) afterwards.
APP_USER="${SUDO_USER:-$(stat -c '%U' "$APP_DIR")}"
as_app_user() {
  if [ "$APP_USER" = "root" ]; then
    "$@"
  else
    sudo -u "$APP_USER" "$@"
  fi
}

echo "==> Fetching latest changes from origin/$BRANCH..."
as_app_user git fetch origin "$BRANCH"

LOCAL="$(as_app_user git rev-parse HEAD)"
REMOTE="$(as_app_user git rev-parse "origin/$BRANCH")"

if [ "$LOCAL" == "$REMOTE" ]; then
  echo "Already up to date ($LOCAL)."
else
  echo "==> Updating from $LOCAL to $REMOTE..."
  # --hard only discards changes to tracked files; secrets.yaml (git-ignored) is preserved.
  as_app_user git reset --hard "origin/$BRANCH"

  if [ -x "$APP_DIR/.venv/bin/pip" ]; then
    echo "==> Reinstalling Python dependencies..."
    as_app_user "$APP_DIR/.venv/bin/pip" install -r "$APP_DIR/requirements.txt"
  fi
fi

echo "==> Enabling detected Bluetooth adapters..."
chmod +x "$APP_DIR/scripts/enable_bluetooth_adapters.sh"
"$APP_DIR/scripts/enable_bluetooth_adapters.sh"

echo "==> Restarting $SERVICE_NAME..."
# "systemctl cat" avoids piping into "grep -q": with pipefail, grep closing the pipe early
# can make the pipeline fail and wrongly skip the restart.
if command -v systemctl >/dev/null 2>&1 && systemctl cat "${SERVICE_NAME}.service" >/dev/null 2>&1; then
  SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
  SUDOERS_FILE="/etc/sudoers.d/${SERVICE_NAME}-shutdown"
  sed \
    -e "s#/home/pi/BLE_app#${APP_DIR}#g" \
    -e "s#User=pi#User=${APP_USER}#g" \
    "$APP_DIR/scripts/ble-central.service" > "$SERVICE_FILE"
  sed "s#^pi ALL=#${APP_USER} ALL=#" \
    "$APP_DIR/scripts/ble-central-shutdown.sudoers" > "$SUDOERS_FILE"
  chmod 0440 "$SUDOERS_FILE"
  visudo -cf "$SUDOERS_FILE"
  systemctl daemon-reload
  systemctl restart "$SERVICE_NAME"
else
  echo "systemd service not found, please restart the app manually (python main.py)."
fi

echo "==> Update complete, now at version $(cat VERSION 2>/dev/null || echo unknown)."
