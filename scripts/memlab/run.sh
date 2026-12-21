#!/bin/sh
set -eu
umask 077
if [ "$#" -lt 2 ]; then
    echo "usage: $0 <data-copy> <telegram-http-plugin> [disabled-switch ...]" >&2
    exit 2
fi
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
bun=$(command -v bun || printf '%s' "$HOME/.bun/bin/bun")
python=$(command -v python3) || { echo 'python3 required' >&2; exit 1; }
# Neither Python nor the daemon inherits the operator's secrets, proxies or Bun settings.
exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8 \
    MEMLAB_DURATION_S="${MEMLAB_DURATION_S:-900}" MEMLAB_INTERVAL_S="${MEMLAB_INTERVAL_S:-30}" \
    MEMLAB_AGENT="${MEMLAB_AGENT:-memlab}" MEMLAB_OUT="${MEMLAB_OUT:-$here/memlab-results}" \
    "$python" -I -B "$here/lab.py" "$bun" "$@"
