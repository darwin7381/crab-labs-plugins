# 測試程序回收清單

本次改動涵蓋 `plugins/telegram-http/` 下 126 個測試檔。以下省略共同的 `.test.ts`，同一檔可能啟動多種程序。

## Item daemon

以下 5 個既有測試會用 `--preload test-fixtures/item-daemon.ts` 啟動服務。另加的 `fixture-process` 專門驗證程序生命週期。

- `net-recover-daemon`、`onsen-pull-comparison`、`onsen-take-daemon`、`onsen-take-reply-ref-daemon`
- `wo197-final`

`item-daemon.ts` 提供測試替身，實際跑的是 `server.ts`。比較舊版的測試也會先載入目前工作樹的守衛。只有測試程序套用父程序、壽命、RSS 檢查。共用的服務日誌變更只處理 stderr 寫入失敗、背壓與 SIGPIPE。

## 共用 daemon 啟動器（42 檔）

在檔案或 describe 宣告階段建立 `tgDaemonFixture()`，每例獨用時傳 `afterEach`。這讓清理函式早於非同步啟動與健康檢查註冊。

- `children-job-rows`、`children-view`、`lanes-open-work-stop`、`lanes-topics-lifecycle`
- `lanes-topics-mode`、`lanes-topics-richlines`、`lanes-topics-send`、`lanes-topics-sendtimeout`
- `lanes-wo141-wall-daemon`、`lanes-wo144`、`main-shell-notice`、`message-tool`
- `model-command-daemon`、`net-recover-daemon`、`onsen-actions-daemon`、`onsen-album-daemon`
- `onsen-album-restart-daemon`、`onsen-connector-actions-daemon`、`onsen-connector-daemon`、`onsen-connector-seg2-daemon`
- `onsen-inbound-daemon`、`onsen-member-control`、`onsen-observation-daemon`、`onsen-pull-daemon`
- `onsen-queue`、`onsen-screen-fast-daemon`、`onsen-screen-menu-daemon`、`onsen-self-handled-daemon`
- `onsen-status-wo162`、`onsen-status-wo165`、`onsen-step2-daemon`、`onsen-step3-daemon`
- `onsen-visible-daemon`、`onsen-wake-daemon`、`rich-inbound`、`screen-status-daemon`
- `wake-decide-daemon`、`watch-harness`、`watch-keep-daemon`、`watch-tool`
- `watch-wait`、`wo197-final`

## 其他直接啟動的服務（10 檔）

包含直接開啟 Telegram HTTP、connector 或 agent-inbox 的測試。程序一啟動就記錄群組，正常結束先送 TERM，逾 1.5 秒仍有成員再送 KILL，並等候群組消失。

- `bench-cred.daemon`、`feed-onsen.daemon`、`lanes-golive-peer-scope`、`mail-ring`
- `onsen-actions-daemon`、`onsen-inbound-daemon`、`onsen-pull-daemon`、`onsen-reply-ref-daemon`
- `usage-wall.daemon`、`wo197-final`

## 私有 tmux（12 檔）

只關閉測試建立的 socket。pane 同時檢查 tmux 與原測試的 PID，最後一個 pane 退出時，私有 server 也會結束。

- `channel-bot-control-wo215`、`main-pane-binding`、`onsen-connector-actions-daemon`、`onsen-connector-seg2-daemon`
- `onsen-screen-fast-daemon`、`onsen-screen-menu-daemon`、`onsen-self-handled-daemon`、`onsen-step2-daemon`
- `onsen-step2`、`screen-status-daemon`、`screen-status-wo168`、`session-finder`

## 等待指令的 Python 車道（45 檔）

這些程序由測試內的 `lanes.ts` 開啟。各自建立程序群組，監看測試 PID 與獨立的存活標記。清理時移除標記並等待車道結束，避免工作目錄刪除時一併刪掉尚未讀取的放行檔。最長 120 秒，RSS 上限 512 MiB。

- `lanes-append`、`lanes-card-update`、`lanes-d8`、`lanes-dff`
- `lanes-e18`、`lanes-golive-c2`、`lanes-golive-c6`、`lanes-golive-handoffs`
- `lanes-golive-replyto`、`lanes-h11`、`lanes-m3-obligations`、`lanes-m4-wake`
- `lanes-m5-runs`、`lanes-mail-handover`、`lanes-mail11023`、`lanes-router`
- `lanes-topics-lifecycle`、`lanes-v-carry`、`lanes-w-a`、`lanes-w-c`
- `lanes-w-f`、`lanes-w-fork`、`lanes-w-i`、`lanes-wo125`
- `lanes-wo127`、`lanes-wo128-final`、`lanes-wo128`、`lanes-wo129`
- `lanes-wo131-boot`、`lanes-wo131`、`lanes-wo132`、`lanes-wo137-receipts`
- `lanes-wo137`、`lanes-wo141-wall`、`lanes-wo144-gate`、`lanes-wo148`
- `lanes-wo172`、`lanes-wo175-reply`、`lanes-wo175`、`lanes-wo177-reply`
- `lanes-y-x2`、`lanes-y-x3`、`mail-ring`、`onsen-wake-hand`
- `sonn-review-11516`

## 需要活 PID 的替身（48 檔）

用受監管的閒置程序模擬主線、同伴或其他仍在執行的程序。Bun 和 Node 測試程序預設最長 10 分鐘、RSS 上限 512 MiB，每 250 毫秒檢查一次。獨立的 `mem-history-replay.ts` 預設跑 15 分鐘，時限依指定長度另加 1 分鐘。

- `fleet-launch`、`lanes-golive-c3`、`lanes-golive-replyto`、`lanes-golive-rules`
- `lanes-m1-delivery`、`lanes-m2-main`、`lanes-m3-obligations`、`lanes-m4-wake`
- `lanes-mail11023`、`lanes-main-adopt`、`lanes-topics-anchor`、`lanes-topics-lifecycle`
- `lanes-topics-target`、`lanes-v-carry`、`lanes-w-b`、`lanes-w-d`
- `lanes-w-e`、`lanes-w-f`、`lanes-w-g`、`lanes-w-race`
- `lanes-wo120`、`lanes-wo127`、`lanes-wo128-final`、`lanes-wo128`
- `lanes-wo129`、`lanes-wo132`、`lanes-wo137-receipts`、`lanes-wo137`
- `lanes-wo144-gate`、`lanes-wo148`、`lanes-wo181`、`lanes-wo201`
- `lanes-y-x4`、`lanes-y-x5`、`main-shell-notice`、`onsen-first-stop`
- `onsen-status-wo162`、`onsen-status-wo165`、`onsen-step3-daemon`、`onsen-step3`
- `onsen-take-daemon`、`onsen-take`、`onsen-visible-lanes`、`onsen-wake-hand`
- `onsen-wake`、`screen-status-daemon`、`sonn-review-11516`、`wo197-final`

## 其他持有資源的程序

- `lanes-archive` 的歷史讀取程序、`lanes-index` 的 SQLite 讀寫者及 `lanes-pl-s0lock` 的 session 持有者也由測試管理。
- `lanes-y-x5` 的 loopback 客戶端在上游 socket 關閉時退出。`onsen-step3` 的慢速 CLI、鎖持有者與並行讀取程序也有保護。
- `onsen-take`、`onsen-step3` 及 `fixture-process` 有個別故意不立即回應 TERM 的替身，以驗證強制回收或獨立的截止時間。
- 其餘已等待結束的一次性 CLI、同步 hook 與同一測試程序內的 HTTP 模擬服務維持原有生命週期。`watch-keep` 既有的指令監管會檢查管線 EOF 與截止時間並回收程序群組。
