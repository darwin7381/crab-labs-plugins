# 任務：1.59.62 在 macOS 上 fleet-launch 的程序開始時間差 8 小時（intl-cache 的副作用），改回來

## 一手證據
- MacBook Air（macOS 27.2.1，正式機同一顆 Bun 1.3.11，系統時區台北）跑 rel-1.59.62 的 `fleet-launch.test.ts`，有一項失敗：

```
(fail) stale > a real process: its start time, and the CLI exit codes (comma list of scripts)
Expected: >= 1797833345
Received: 1797804546
```

- 差 28,799 秒，差不多 8 小時
- 上一版 state-store（沒有 intl-cache）在同一台 Air 上這項是過的；Linux 工作站（UTC）也過
- 原因是 commit 8e1e5203（state-store）／50a2e088（intl-cache）把 `processStartEpoch` 裡每次呼叫的 `Intl.DateTimeFormat().resolvedOptions().timeZone`，改成以 `process.env.TZ` 當 key 快取。key 相同時（例如都是 undefined），Bun 實際的時區可能已經不同（bun test 會把時區設成 UTC），快取就拿到舊的時區名，ps 印出來的本地時間被用另一個時區解讀
- 我在同一台 Air 實測：**不帶任何參數**的 `Intl.DateTimeFormat()` 和 `new Intl.DateTimeFormat()`，各呼叫 3,000 次再 GC，64 B／160 B 都是 **0**。會漏的只有帶 locale 或 timeZone 參數的。所以這裡本來就不必快取

## 要做的
1. `fleet-launch.ts` 的 `processStartEpoch`：拿掉 `psTimeZones` 快取，回到每次呼叫時讀 `Intl.DateTimeFormat().resolvedOptions().timeZone`
2. `intl-cache-static.test.ts`：允許不帶參數的 `Intl.DateTimeFormat()`／`new Intl.DateTimeFormat()`，只擋帶 locale 或 options 的。在 `docs/intl-cache.md` 補一句：不帶參數的實測不漏
3. 加回歸測試：同一個行程裡 `process.env.TZ` 和實際時區在兩次呼叫之間改變，`processStartEpoch` 的結果都對（在 Linux 也要能重現舊的錯）
4. `CHANGELOG.md` 的 1.59.62 項目不用改

## 分支
- `~/codex-dev/rel-1.59.62` 正在跑全套測試，**不要動那個工作樹**
- 用 `git worktree add -b fix-lstart ~/codex-dev/fix-lstart origin/rel-1.59.62` 開新的，在那裡做，小步 commit，不 push

## 規矩
- 只在工作站做；不碰正式機、Mac mini、agent 資料夾；不送任何東西；不讀不印憑證
- 測試一律用：

```
T=$(mktemp -d /tmp/rel-XXXX)
trap 'rm -r "$T"' EXIT
TMPDIR=$T CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun-versions/1.3.11/bun test …
```

- 跑 `fleet-launch.test.ts`、`intl-cache*.test.ts`、相關測試；全套等我在 Air 上跑

## 回報（最後一則，繁體中文）
- 改法
- commit
- 測試數字
