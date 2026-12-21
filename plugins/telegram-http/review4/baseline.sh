#!/usr/bin/env bash
# Run the third review inputs against immutable pre-branch implementations.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
dev=$(dirname "$repo")
review=${REVIEW3:-$dev/parity-review3}
T=$(mktemp -d /tmp/rel-XXXX)
trap 'rm -r "$T"' EXIT
p=plugins/telegram-http
git -C "$repo" archive 93c31606 "$p/*.ts" "$p/package.json" | tar -x -C "$T"
git -C "$dev/codex-accounts" archive 87cfc6b tools/codex-swap.py | tar -x -C "$T"
git -C "$dev/jcs-usage-wall" archive b76edfa tools/harness/{usage_wall.py,install.sh} | tar -x -C "$T"
ln -s "$repo/$p/node_modules" "$T/$p/node_modules"
mkdir "$T"/{home,bin}
for name in ssh scp curl wget launchctl systemctl claude codex agy tmux ps; do ln -s /bin/false "$T/bin/$name"; done
cd "$T"
env -i HOME="$T/home" PATH="$T/bin:$HOME/.bun-versions/1.3.11:/usr/bin:/bin" TMPDIR="$T" CRAB_LABS_PLUGINS_ENV=/dev/null \
  PYTHONDONTWRITEBYTECODE=1 USAGE_WALL_RESTART_CMD=/bin/false GIT_ALLOW_PROTOCOL=file TZ=Asia/Taipei \
  python3 -B "$here/../review3/offline.py" python3 -B "$here/baseline.py" "$review"
