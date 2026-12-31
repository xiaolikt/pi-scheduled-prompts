#!/bin/bash
set -eu
cd -- "$(dirname -- "$0")"
# A version-managed Node installation can move between upgrades.
for runtime in "${PI_SCHEDULE_NODE:-}" "$(command -v node || true)" "$HOME/.local/share/pi-node/current/bin/node" $(find "$HOME/.nvm/versions/node" -path '*/bin/node' -type f 2>/dev/null | sort -Vr); do
    [[ -x "$runtime" ]] || continue
    if "$runtime" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(+(a<22 || (a===22 && b<19)))'; then
        export PATH="$(dirname "$runtime"):$HOME/.local/bin:$PATH"
        if [[ -f dist/restore.js ]]; then
            exec "$runtime" --input-type=module -e 'import {restore} from "./dist/restore.js"; restore()'
        fi
        exec "$runtime" --input-type=module -e 'import {restore} from "./restore.ts"; restore()'
    fi
done
echo "pi-scheduled-prompts requires Node.js 22.19+" >&2
exit 1
