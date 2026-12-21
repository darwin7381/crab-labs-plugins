#!/bin/sh
# Scope all test inputs and reports to one disposable copy.
set -eu
umask 077
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
plugin=${1:-"$here/../../plugins/telegram-http"}
work=$(mktemp -d /tmp/rel-XXXX)
trap 'rm -r "$work"' EXIT
data=$work/data
mkdir -p "$data/.telegram-state/lanes" "$data/.telegram-state/onsen" "$data/.lanes"
sid=11111111-2222-4333-8444-555555555555
printf '%s\n' "$sid" > "$data/.lanes/main-expected"
printf '%s\n' '{"type":"user","message":{"role":"user","content":"hello"}}' > "$data/$sid.jsonl"
printf '%s\n' '{"lanes":{"memlab.worker.1":{"id":"memlab.worker.1","kind":"worker","n":1,"session_id":"w1","thread":"t","status":"idle","created":"","last":"","runs":0,"tokens_in":0,"tokens_out":0,"transcript":"/absent/w1.jsonl"}},"threads":{"t":{"id":"t","lane":"memlab.worker.1","peer":null,"hops":0,"tokens":0,"created":"","last":""}}}' > "$data/.lanes/state.json"
ts=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
cat > "$data/.telegram-state/lanes/state.jsonl" <<EOF
{"ts":"$ts","rec":"main","id":"gen","state":"idle","session_id":"$sid","transcript_path":"/absent/$sid.jsonl","pid":2000000000}
{"ts":"$ts","rec":"run","id":"ev#1","state":"queued","event":"ev","lane":"memlab.worker.1","attempt":1,"ev":{"id":"ev","source":"mesh","from":"main","text":"test","meta":{},"notif":{"method":"","params":{}}},"priority":3,"enqueued":"$ts"}
EOF
printf '%s\n' '{"k":"s","r":{"agent":"memlab","state":"idle"}}' > "$data/.telegram-state/onsen/spool.jsonl"
# The runner must never open these, even when the caller left them in the copy.
mkfifo "$data/.telegram-state/.env" "$data/.telegram-state/mesh-credential" "$data/.telegram-state/bot.lock"
export MEMLAB_AGENT=memlab MEMLAB_OUT=$work/out MEMLAB_DURATION_S=${MEMLAB_DURATION_S:-24} MEMLAB_INTERVAL_S=${MEMLAB_INTERVAL_S:-4}
if [ "$#" -gt 0 ]; then shift; fi
"$here/run.sh" "$data" "$plugin" "$@"
case " $* " in
  *" lanes "*) if grep -q 'lane run(s) restored' "$work"/out/*/daemon.log; then exit 1; fi ;;
  *) grep -q '1 lane run(s) restored' "$work"/out/*/daemon.log ;;
esac
grep -q 'committed' "$work"/out/*/mimalloc.log || grep -q 'mi_commit MiB' "$work"/out/*/summary.txt
grep -q 'shutting down' "$work"/out/*/daemon.log
test ! -e "$data/.telegram-state/lanes/state.db"
test -f "$data/.telegram-state/lanes/state.jsonl"
