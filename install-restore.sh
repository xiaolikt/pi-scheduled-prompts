#!/bin/bash
set -eu
cd -- "$(dirname -- "$0")"
dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p -- "$dir"
unit="$dir/pi-scheduled-prompts-restore.service"
if [[ -e "$unit" ]] && ! grep -qxF '# Managed by pi-scheduled-prompts' "$unit"; then
    echo "Existing unmanaged service at $unit" >&2
    exit 1
fi
cat >"$unit" <<UNIT
# Managed by pi-scheduled-prompts
[Unit]
Description=Restore Pi background schedules
StartLimitIntervalSec=0

[Service]
Type=oneshot
Environment="PI_SCHEDULE_NODE=$(command -v node)"
ExecStart=/bin/bash "$PWD/restore.sh"
Restart=on-failure
RestartSec=30s

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now pi-scheduled-prompts-restore.service
