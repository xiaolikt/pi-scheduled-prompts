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
# Without lingering, systemd starts the user manager only at desktop login.
if ! loginctl show-user "$USER" -p Linger 2>/dev/null | grep -qx 'Linger=yes'; then
    echo "Warning: lingering is off for $USER; jobs are restored only after this user logs in." >&2
    echo "To restore them before login: loginctl enable-linger $USER" >&2
fi
