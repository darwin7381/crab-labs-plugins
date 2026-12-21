#!/usr/bin/env bash
set -euo pipefail
T=$(mktemp -d /tmp/rel-XXXX)
trap 'rm -r "$T"' EXIT
export TMPDIR="$T"
review=$(cd "$(dirname "$0")" && pwd)
dev=$(cd "$review/../../../.." && pwd)
wall=$(cd "$review/../../.." && pwd)
bun_dir="$HOME/.bun-versions/1.3.11"
mkdir -p "$T"/{home,accounts,old-accounts,jcs,base,bin}
tar -C "$dev/codex-accounts" -cf - DEPLOY.md tools/{codex-swap,codex_quota,quota-poller}.py tests/{fleet,test_review,test_swap,test_poller,deploy,test_runner_profiles}.py quota-pwa/{server.py,static/app.js} | tar -x -C "$T/accounts"
git -C "$dev/codex-accounts" archive 87cfc6b tools/{codex-swap,quota-poller}.py quota-pwa/{server.py,static/app.js} | tar -x -C "$T/old-accounts"
(cd "$dev/jcs-usage-wall" && tar -cf - tools/harness/usage_wall.py tools/harness/install.sh tools/harness/tests/test_usage_wall*.py) | tar -x -C "$T/jcs"
git -C "$dev/jcs-usage-wall" show b76edfa:tools/harness/usage_wall.py > "$T/base/usage_wall.py"
(cd "$wall" && tar -cf - plugins/telegram-http/{*.ts,codex-runner/*.ts,codex-runner/runner-gate.py,test-fixtures/status-v1-check.ts,bunfig.toml,package.json}) | tar -x -C "$T"
plugin="$T/plugins/telegram-http"
ln -s "$wall/plugins/telegram-http/node_modules" "$plugin/node_modules"
# The archived tests have no .git. Use the same immutable blob they request.
sed -i "s@old = subprocess.check_output(.*@old = Path('$T/base/usage_wall.py').read_bytes()@" "$T/jcs/tools/harness/tests/test_usage_wall_review.py"
for name in ssh scp curl wget launchctl systemctl claude codex agy tmux ps; do ln -s /bin/false "$T/bin/$name"; done
cd "$T"
run_local() {
  env -i REVIEW_PRIOR="$T/prior/plugins/telegram-http/codex-runner/codex-runner.ts" HOME="$T/home" PATH="$T/bin:$bun_dir:/usr/bin:/bin" TMPDIR="$T" CRAB_LABS_PLUGINS_ENV=/dev/null \
    PYTHONDONTWRITEBYTECODE=1 USAGE_WALL_RESTART_CMD=/bin/false CODEX_ACCOUNTS_TEST_REPO="$T/accounts" \
    GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file TZ=Asia/Taipei python3 -B "$review/offline.py" "$@"
}
group=${1:-all}
if [[ $group = r4 ]]; then (cd "$plugin" && run_local bun test --timeout 15000 ./runner-round4.test.ts); fi
if [[ $group = deploy || $group = runner || $group = all ]]; then
 mkdir "$T/prior"
 git -C "$wall" archive 93c31606 'plugins/telegram-http/*.ts' plugins/telegram-http/package.json | tar -x -C "$T/prior"
 ln -s "$plugin/node_modules" "$T/prior/plugins/telegram-http/node_modules"
fi
if [[ $group = baseline || $group = all ]]; then
 (cd "$plugin" && run_local bun test --timeout 15000 ./runner-review.test.ts ./usage-wall.test.ts ./codex-runner/agy.test.ts)
 (cd accounts/tests && run_local python3 -B -m unittest test_review test_swap test_poller)
 (cd jcs/tools/harness/tests && run_local python3 -B -W ignore::ResourceWarning -m unittest test_usage_wall_review test_usage_wall_runner)
fi
if [[ $group = runner || $group = all ]]; then
 (cd "$plugin" && run_local bun test --timeout 15000 ./runner-round3.test.ts ./runner-round4.test.ts)
fi
if [[ $group = keeper || $group = all ]]; then
 run_local python3 -B -m unittest -v jcs.tools.harness.tests.test_usage_wall_round3 jcs.tools.harness.tests.test_usage_wall_install
 run_local python3 -B "$review/../review4/receipt.py"
fi
if [[ $group = deploy || $group = all ]]; then
 run_local python3 -B accounts/tests/deploy.py
 (cd accounts/tests && run_local python3 -B -m unittest -v test_runner_profiles)
fi
if [[ $group = crash || $group = all ]]; then run_local python3 -B "$review/crash.py"; run_local python3 -B "$review/../review4/gate.py"; fi
