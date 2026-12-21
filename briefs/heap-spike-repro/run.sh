#!/bin/sh
set -eu
root=$(CDPATH='' cd "$(dirname "$0")/../.." && pwd)
cd "$root"
bun="${BUN:-$HOME/.bun-versions/1.3.11/bun}"
[ -x "$bun" ] || { echo 'Set BUN to an absolute Bun 1.3.11 path.' >&2; exit 1; }
scratch=$(mktemp -d /tmp/heap-spike-probe.XXXXXXXX)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/home"
run() {
  env -i PATH=/usr/bin:/bin HOME="$scratch/home" TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null \
    "$bun" --no-env-file --no-install "$@"
}
run briefs/heap-spike-repro/cost.ts
if [ "${1:-}" = --current ]; then
  probe=$root/briefs/heap-spike-repro/probe.ts
  echo 'Using working tree' >&2
else
  git archive 3860e31b -- ':(glob)plugins/telegram-http/*.ts' > "$scratch/source.tar"
  tar -xf "$scratch/source.tar" -C "$scratch"
  ln -s "$root/plugins/telegram-http/node_modules" "$scratch/plugins/telegram-http/node_modules"
  mkdir -p "$scratch/briefs/heap-spike-repro"
  probe=$scratch/briefs/heap-spike-repro/probe.ts
  cp briefs/heap-spike-repro/probe.ts "$probe"
  echo 'Using 3860e31b' >&2
fi
run "$probe" wall 135 6 1
run "$probe" wall 135 6 2
run "$probe" wall 210 6 1
run "$probe" wall 135 10 1
run "$probe" wall 210 10 0
run "$probe" wall 210 10 1
run "$probe" wall 210 10 3
run "$probe" compact 210 10 3
run "$probe" fifo 64
run "$probe" history 64
run "$probe" reports 64
run "$probe" observation
