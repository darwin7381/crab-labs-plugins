# Chiron take 合併驗證

## 第六輪 · Mac mini 回報 · telegram-http 1.59.55

以下為 Linux txmonster01、Bun 1.4.2 的結果。尚未驗過 Bun 1.3.11 或實體 Mac。前一輪的全套數字早於這三個變更。

### 重現與修正

- `4a1de16` 的 S0 測試改用 stdin 管道，確認持有者仍存活並擋下兩個重試週期後才放行，再驗證只恢復一次。`b92b4b4` 和 `730dc31` 的測試、程序辨識與 session 判斷程式相同。兩版各自原樣跑均 3/3。確認持有者後刻意等 1,200 ms，兩版都在檢查 spawn 次數時得到 2，預期為 1。原來的持有者只活 1,500 ms，可能在 500 ms 的觀察期內退出。改完連跑五輪 15/15，另外在 `730dc31` 套新測試並保留延遲也 3/3。沒有更動路由邏輯。
- `c508729` 把索引復原改用獨立檔案 `.lanes-index-recovery.lock`。只在發現損壞時透過 Bun FFI 呼叫系統的 `flock`。關閉 fd 或程序退出會釋鎖。拿鎖後仍核對裝置、inode 及 SQLite 附檔，保留原始壞檔供檢查。舊版第 29 行對另一個 `.lanes-index-recovery.sqlite` handle 開交易。刻意破壞這個鎖庫能重現同一行的 `SQLITE_NOTADB`，無法據此認定 Mac 當時鎖庫也已損壞。新雙程序測試 20/20，另驗等待後釋鎖、逾時保留原檔、持有者被終止後釋鎖共 3/3。
- `134d678` 讓 `launchedAt` 和 registry 共用 UTC 的 `ps -o lstart=`，解析時也指定 UTC。Linux 一般讀 `/proc`。未設 `TZ` 時，這台主機的 `bun test` 在 UTC，外部 `ps` 在台北時區。強制走 Mac 的 `ps` 路徑，舊程式把同一 PID 的開始時間算晚 28,800,000 ms，測試建立的三個指令時間落在新行程之後。用原五組註冊與逐字稿資料、實際 Registry、daemonChildren 和通知狀態檔，直接呼叫讀取器，舊版 0/5，修正後 5/5、33 個斷言，時差歸零。這項實驗省略 HTTP 與 hook，顯示 1.4.2 也能觸發該時區問題。兩個離線通知測試另在未設 TZ、台北、紐約與柏林各跑一次，8/8。

### 驗證範圍

從本機 Git 物件另建 `134d678` 的乾淨 clone，沿用已安裝的依賴。空白設定檔為 0 bytes，使用 `--no-env-file`，暫存目錄和 HOME 均在 repo 內。13 個相關測試檔選跑 105 過、0 敗、587 個斷言，6.93 秒。含 1.59.53、1.59.54 直接回退讀取及四組 macOS 程序輸出。排除 9 個需要 socket 的案例。另跑索引與 S0 兩檔 15 過、0 敗、79 個斷言。各組有重疊。

這次 runner 禁止本機監聽，`main-shell-notice.test.ts` 整檔 2 過、5 敗，均在 mock 的 `listen` 收到 `EPERM`，尚未進到 hook。環境只有 Bun 1.4.2，沒有 1.3.11 安裝檔或快取，外部套件站也不在允許範圍內。仍需在可開本機 socket 的 Linux 與 Mac 用 1.3.11 跑全套。Mac 請保留未設 TZ 的條件，確認兩個索引各保留一份壞檔並從 JSONL 重建、五組 hook 均只送出一次三個標題、S0 持有者退出後才啟動一次。若仍失敗，需第一個失敗斷言與去識別化堆疊。未修改 codex-runner。

## 第五輪 · Call 18009 · telegram-http 1.59.55

從 `730dc31` 追查車道單獨遇到 429 的失敗。`c177d09` 包含本輪全部程式與 take 測試變更，`bed9dae` 只調整 worker 測試的讀檔時機。兩份版本檔皆維持 1.59.55，包含 1.59.54 定版 `b92b4b4`。只在 `codex/v2-into-main` 提交，未推送或部署。

### 第二次重啟後，探測晚於測試期限

`730dc31` 的 `onsen-take-daemon.test.ts` 第 2905 行在等工作 204 的 `in_session`，第 2906 行才等 `state.json` 清除 `last_limit_refusal`。第 2899 行先通過的是另一車道的 203。`in_session` 只代表進入工作階段。執行時確實呼叫到模型，且沒有再遇到用量上限時，`runEnded` 才清除該車道的拒絕時間並呼叫 `saveState()`。排隊的其他工作也可能先探測。

- `laneMayTake` 用本機拒絕時間加 60 秒。舊 `ItemPeek.dueAt` 把這個期限當成伺服器時間，又扣掉啟動時探得的時差。Onsen 慢時會晚醒，快時可能因算出已過期而漏排。`004fe23` 的車道計時和 `56eba3e` 的 Onsen 時差校正合併到 `0119abb` 後即能重現。該版仍用 `writeJsonAtomic` 整份存檔。`b92b4b4` 尚未包含這個測試或欄位。
- 本機為 Linux txmonster01、Bun `1.4.2+744846f84`。這個案例的模擬 Onsen 按事件推進 `as_of`，daemon 等待及重啟期間本機時鐘繼續走。每次開機重估時差，前面多花的時間會放大到下一次重啟。舊版無額外延遲時，長短兩種暫存路徑各 3/3 通過。一次追蹤在第二次重啟就緒後第 4,841 ms 才看到 204，距離 5 秒上限只剩 159 ms。
- 另一份診斷副本只在首次啟動前增加 175 ms。第二次重啟就緒時，本機剩 730 ms，估得時差 −4,363 ms，舊計時器排成 5,093 ms。等到第 5,005 ms 逾時，目標車道仍僅跑過兩次，204 尚未進入 session。繼續觀察到第 5,135 ms 已清除磁碟欄位，第 5,226 ms 才看到 204 的 `in_session`。這與回報的耗時及行號相符。缺少原始失敗當次的分段計時，無法斷定當時慢在哪一段。
- 改用本機毫秒排定 429、同伴暫停和 2 秒重試。只有來自 Onsen 的 `not_before`、`next_not_before` 在讀入時換算一次。若本機期限在判斷與設定計時器之間到期，立即重查。原測試與 5 秒上限均保留。

### 本輪跑過的測試

下表是同一個 429 測試。延遲用暫存 preload 在第一次啟動 `item-daemon.ts` 的 `Bun.spawn` 之前等候，後兩次重啟不加延遲。測試本身沒有改動。

| 版本 | 額外延遲 | 通過 / 執行 | 單次耗時範圍 |
|---|---:|---:|---:|
| `004fe23`，合併前 | 550 ms | 3 / 3 | 3,385–3,407 ms |
| `0119abb`，整份存檔 | 550 ms | 0 / 3 | 9,627–9,678 ms |
| `730dc31` | 0 ms | 6 / 6 | 8,933–9,100 ms |
| `730dc31` | 175 ms | 0 / 3 | 9,447–9,507 ms |
| `730dc31` | 550 ms | 0 / 3 | 10,192–10,214 ms |
| `c177d09` | 175 ms | 3 / 3 | 4,191–4,220 ms |
| `c177d09` | 550 ms | 3 / 3 | 4,600–4,622 ms |

原案例只有兩條車道，`packStateRows` 到 256 列才啟用。新增兩案強制載入 256 條車道，讓模擬 Onsen 快、慢各 120 秒。舊程式 0/2，修正後 2/2、34 個斷言。兩案都驗證首次重新取得執行權的時間、正常退出、只有目標車道清除拒絕時間，再強制重啟，核對磁碟和 `/lanes/status`。另用暫存測試保留原始拒絕時間，實等一分鐘。兩案第 59 秒都還在等，第 60,012 ms 取得執行權。重啟後兩案的拒絕時間仍已清除，2/2、32 個斷言。

全套以本機 Git 物件另做單分支乾淨 clone，沿用本機依賴。從 `plugins/telegram-http` 執行 `bun test --no-env-file`，`CRAB_LABS_PLUGINS_ENV` 指向零位元組檔。再從根目錄執行 `bun test --no-env-file --parallel=5`，載入插件的 `test-preload.ts`，將舊版測試目錄指向本機取出的 `657b03b`、`a8875aa`、`b92b4b4`。網路限於 127.0.0.1。為了只寫在 repo 內，HOME、暫存目錄與 tmux socket 都隔離在 repo 內，`TMPDIR` 使用短路徑別名。全套另用 preload 將三個固定的 `/tmp` 前綴改到隔離目錄，憑證路徑只用記憶體模擬。三次單檔測試都用 `c177d09` 的新 clone，未加路徑 preload。以下各列覆蓋範圍重疊，部分套件同時在不同副本執行，數字不相加。

| 範圍 | 檔案 | 通過 | 失敗 | 略過 | 斷言 | 耗時 |
|---|---:|---:|---:|---:|---:|---:|
| `730dc31` 單跑 daemon | 1 | 174 | 0 | 0 | 1,937 | 661.43 s |
| `c177d09` telegram-http 首次依序執行 | 305 | 3,079 | 1 | 13 | 26,184 | 1,913.25 s |
| `bed9dae` telegram-http 依序重跑 | 305 | 3,080 | 0 | 13 | 26,189 | 1,902.44 s |
| `c177d09` 全庫 5 路並行，附歷史版本 | 310 | 3,118 | 1 | 11 | 26,319 | 691.79 s |
| `bed9dae` 全庫 5 路並行，附歷史版本重跑 | 310 | 3,119 | 0 | 11 | 26,321 | 689.06 s |
| take 三檔 | 3 | 396 | 0 | 0 | 3,514 | 695.42 s |
| 單跑 daemon，第一份 clone | 1 | 176 | 0 | 0 | 1,972 | 669.52 s |
| 單跑 daemon，第二份 clone | 1 | 176 | 0 | 0 | 1,972 | 668.41 s |
| 單跑 daemon，第三份 clone | 1 | 176 | 0 | 0 | 1,972 | 663.53 s |
| 時鐘、暫停與轉手 | 2 | 7 | 0 | 0 | 120 | 9.52 s |
| 只供狀態比對的 daemon 副本 | 1 | 176 | 0 | 0 | 1,972 | 670.17 s |

- `bun build --no-env-file --target=bun server.ts` 成功，450 個模組，3.73 MB。本機離線執行版本保護檢查，408/408 通過。
- TypeScript 5.6.3 對本輪 9 個 TypeScript 檔及相依檔執行 `--noEmit --strict --skipLibCheck`，`730dc31` 與 `bed9dae` 都報 55 項錯誤，移除行列號後逐字相同。這是已執行、未全綠的額外檢查。
- `c177d09` 依序執行時，`lanes-topics-model.test.ts` 在 Python 建立 `argv.jsonl` 後、第一行寫完前解析，得到 `Unexpected EOF`。暫存副本在建檔與寫入之間加 80 ms，原案連續 3 次失敗。`bed9dae` 待同一份內容讀到換行才解析，同條件整檔連跑 3 次共 12/12。模型斷言與等待上限都保留。
- `c177d09` 並行全庫的 `real daemon startup: unset` 在啟動就緒檢查逾時。`d4f6d8c` 診斷副本的 `lane_close` graceful exit 案例也在同一處逾時。兩次都是 `daemon()` 在 5 秒內未從 `/healthz` 取得預期 PID，尚未開始測試各自的功能。單跑前者 20/20（496–542 ms），兩組整組重跑 10/10、118 個斷言。這兩次啟動逾時的成因未確認，未調長等待時間。
- 初期隔離設定使 tmux 的 socket 路徑過長，記憶體模擬也缺少檔案狀態。調整前後的 5 檔分別為 64 過 20 敗、84 過 0 敗。第一輪全庫執行時還有兩項 tmux 啟動失敗，改用專用短 socket 後重跑相關 8 檔 39/39。另一次只挑 WO-148 的一項執行，略過了同檔前面建立交接資料的步驟，重跑兩個完整相關檔案 37/37。

### take 狀態檢查

另在診斷副本中每 60 ms 比對可序列化的記憶體狀態和 `state.json`，只記錄欄位名與次數。初輪 `97f469b` 取樣 8,245 次，`main_reply` 有 112 次差異。再以個別測試檢查拒收、重試、排隊與收據完成後的落盤時點。`c177d09` 共取樣 8,238 次，涵蓋 171 個程序、21 個最外層欄位。取樣時未發現欄位差異，讀取錯誤 0 次。

| 欄位 | 修正和回歸證據 |
|---|---|
| `thread_sent` | 收到兩筆拒收時，300 筆中記憶體只剩 298，磁碟仍有 300，重啟補送 0/2。現在同一回應合併寫回，記憶體和磁碟都是 298，未立即重送，新程序下次同步補送 2/2。`thread_epoch` 在同步時才產生。 |
| `main_reply` | 成功回覆後、Stop 之前即保存既有的最近回覆摘要。原本此時從磁碟讀到 `undefined`。 |
| `threads.hops`、`threads.last` | 兩次未獲准的領取曾讓記憶體從 6 變 8、磁碟仍是 6。現在都維持 6，真正交回時才變 7。沒有 BTCC 編號、在 429 等候中的 Call 也從記憶體 2、磁碟 1 修到兩邊都是 2。兩個舊版失敗案例修後通過，共 53 個斷言。 |
| `threads.fu_fp` | 已收到收據但沒有待送追蹤工作時，也保存比對結果所需的指紋。驗證點在車道退出前。已有同步存檔時沿用該次寫入。 |

另核對 `keeper_clear_used`、車道啟停與關閉、`pending_lane_returns`、`holds`、`steering`、`followups`、進出站對照、交回與已領工作。排隊和領取進度另有日誌與 `claims.json`。`wallProbe`、`keeperProbe` 在每次判斷時重算。取樣無法涵蓋所有中斷點。

### 本輪跑不了的與限制

- 插件全套預設略過兩項需要舊版目錄的回退測試，已在全庫提供 1.59.53、1.59.54 後補跑。剩餘 11 項中有 8 項缺 Chiron 標註畫面、舊紀錄、JCS 或 Python 驗證器，2 項缺 Genesis 時鐘 shim，1 項需 macOS launchd 和 lsof。
- 未直接使用 repo 外的 `/tmp/sonn-rel1555` 或 `TMPDIR=/tmp`。未連正式服務或測試台。診斷副本、暫存 preload 與測試日誌均未提交。

### 待負責人決定

本次 429 修正沒有新增需裁決的行為。本輪未重測第四輪記載的 sandwich-master 記憶體差異，該項取捨仍由發版負責人判斷。

## 第四輪 · Call 17954 · telegram-http 1.59.55

`1481336` 將 `origin/sonn/rel-1554` 的定版 `b92b4b4` 合入 `6b2726b`。兩份 manifest 的版本均為 1.59.55，CHANGELOG 從 1.59.54 起與定版逐位元組相同。下方第三輪使用 `bbd42f1` 的原地轉換方式與數據已由本輪取代。只在本機分支 `codex/v2-into-main` 提交，推送交由 runner 處理，未部署。

### 本輪跑過的測試

Linux、Bun 1.4.2，使用本機相依套件。從本機 Git 物件分別取出 `a8875aa`、`b92b4b4` 與 `657b03b` 的完整 telegram-http 程式，將 `LANES_15953_DIR`、`LANES_15954_DIR`、`LANES_15952_DIR` 指向對應目錄。每次測試使用隔離的 HOME、暫存目錄與 tmux socket。測試及子程序的網路連線限於 127.0.0.1，指定憑證路徑的測試資料以記憶體模擬。兩個既有測試使用的三個固定 `/tmp` 前綴也透過暫存 preload 改放在 repo 內。沒有連測試台或正式服務。

從 repo 根目錄用 `bun test --no-env-file --parallel=5` 執行全庫，另拿掉 `--parallel=5` 依序執行。兩者都載入上述路徑設定及 `plugins/telegram-http/test-preload.ts`。另分四組重跑，前三組指定檔案清單，第四組在插件目錄執行 `bun test --no-env-file ./onsen-take*.test.ts`。以 Git 追蹤的測試檔清單核對覆蓋範圍。專項與全庫有重疊，各列不相加。

| 範圍 | 檔案 | 通過 | 失敗 | 略過 | 斷言 | 耗時 |
|---|---:|---:|---:|---:|---:|---:|
| 初跑，隔離環境修正前 | 310 | 3,040 | 50 | 11 | 25,674 | 687.83 s |
| 第二次，修正 tmux 後 | 310 | 3,080 | 36 | 11 | 26,043 | 688.03 s |
| 隔離環境修正後，`ad6274d` | 310 | 3,116 | 0 | 11 | 26,274 | 692.61 s |
| **定版全庫，`59dbe5d`，5 路並行** | **310** | **3,116** | **0** | **11** | **26,274** | **691.91 s** |
| **定版全庫，同一版本依序執行** | **310** | **3,116** | **0** | **11** | **26,273** | **1,928.03 s** |
| 分組一 | 100 | 844 | 0 | 5 | 7,142 | 475.58 s |
| 分組二 | 104 | 895 | 0 | 4 | 7,550 | 382.20 s |
| 分組三 | 103 | 984 | 0 | 2 | 8,117 | 379.15 s |
| 分組四，定版 take 專套 | 3 | 393 | 0 | 0 | 3,466 | 699.87 s |
| 調整清理程序前的 take 專套 | 3 | 393 | 0 | 0 | 3,466 | 700.76 s |
| 五輸入 pull 對照定版 1.59.54，3 次 | 1 | 3 | 0 | 0 | 183 | 每次 11.37–11.41 s |
| B2，10 次 | 1 | 10 | 0 | 0 | 220 | 共 1,112.33 s |
| 1.59.54 原版回歸檔 | 5 | 49 | 0 | 0 | 476 | 8.26 s |
| 本版相同五檔，含兩版直接回退 | 5 | 54 | 0 | 0 | 565 | 9.88 s |
| `lanes-history.test.ts` 另跑 | 1 | 9 | 0 | 0 | 85 | 2.09 s |
| 三版各自離線回退至 1.59.52 | 1 | 21 | 0 | 0 | 132 | 每版 0.662–0.694 s |
| 歸檔與 peer 重送 | 2 | 11 | 0 | 0 | 67 | 0.784 s |
| watch 和 Onsen 文字格式 | 2 | 12 | 0 | 0 | 104 | 1.358 s |
| 日誌 256 bytes 輪替與摘要 | 2 | 13 | 0 | 0 | 212 | 0.826 s |

- `eaed4e9` 固定五輸入測試基準為 `b92b4b4d7d06ef87b88ea60c0d44c711da967500`。兩版各用 Telegram 和 inbox 程序，adam 用 pull、lab-relay 設為 take。mail、Call、Joey、`/clear`、`/model sonnet` 產生的 3 則通知及 metadata、2 個 pane 指令、5 個順序 ACK、8 筆交付事實與控制回覆一致。比對時沿用時戳和動態 ID 正規化，保留去重關係。沒有讀取 Items。
- B2 每次啟動新 Bun 程序，執行 `bun test --no-env-file -t "idle ticks deliver each due" ./lanes-open-work-stop.test.ts`。各選中 1 項、過濾 19 項，耗時 111.17–111.31 秒。
- 回歸檔案為 `lanes-history`、`lanes-index`、`lanes-state-file`、`lanes-unarchive`、`lanes-wo127`。包含 SQLite 競爭與損壞復原、交錯列舉、歸檔壓縮順序、重用 key、thread 同步、存檔失敗備援、缺段時的決定卡、明確狀態目錄、PID、鎖、連接埠與不完整的歸檔末列。另用三個版本各自歸檔及輪替，停機回退工具各執行兩次，再由 1.59.52 讀回。各版 7/7 項通過。
- `bun build --no-env-file --target=bun server.ts` 指定暫存輸出目錄成功，450 模組、3.72 MB。以本地 refs 模擬執行 `tools/pre-push`，408 個 canary 缺少 0 個。
- 本輪取代上一輪「把舊檔原地轉成位移表」的測試預期，改為核對舊檔內容完全相同、無效舊游標未被採用、跨段更正與承諾仍有效。`peer-results.test.ts` 改移除 v2 索引再驗證補建。保留精確批次查詢、失敗後繼續摺疊、take 與定版 1.59.54 的回歸斷言。第二輪逐項列出的舊合約取捨仍適用。
- 額外使用 TypeScript 5.6.3 執行 `--strict --noEmit --skipLibCheck`，沿用第三輪的型別套件。共用索引、索引測試、日誌、狀態、peer、重播程式等 7 檔通過。擴至第三輪相同的五個入口與相依檔後仍有 29 項診斷，`b92b4b4` 也有 29 項。另從五個變更過的測試檔檢查相依程式，共 46 項診斷。兩次擴大檢查的檔案、錯誤碼、訊息與次數均和本輪起點相同。

### 索引與直接回退

- Telegram 與 inbox 使用同一個 `LANES_DIR/journal-index.v2.sqlite`，單一 `BEGIN IMMEDIATE` 建立帳本位移、`peer_cursor` 和 `peer_change` 等結構。1.59.54 的 v2 帳本及游標原檔沿用。沒有 v2 索引時，從原始日誌分段建立。1.59.53 的全文索引 `journal-index.sqlite` 及舊 take 的 `state.jsonl.peer.sqlite` 保留不動。歷史 Call 的證據從狀態日誌補建，查詢依提交時間判定。
- 將 `b92b4b4` 的直接回退測試放到上一輪 `51461f2` 的臨時副本，1.59.53 開機時重現 `table ledger has no column named ts`，0/1 通過。本輪的 `lanes-history.test.ts` 檢查實際版本，讓兩個舊版分別啟動，再以 1.59.55 追加帳本並建立 Call 證據。沒有刪檔、合併日誌或跑回退工具。兩個舊版都能直接啟動並讀到兩筆帳本。再次升級後查詢相同，交接前的持有人可查，v2 索引的 inode 未變。
- 另以本機 Bot API 替身啟動各版 `server.ts`，等 `/healthz` 的非同步版本欄位就緒。對 1.59.53 與 1.59.54 各跑兩條路徑，一條由舊版升級、回退、再升級，一條從沒有索引的 1.59.55 起跑、回退、再升級。每次都讀取輪替段與活動檔，追加一列重查，再留一列給下次開機補讀。14/14 次啟動、28/28 次 MCP `ledger_query`、142 筆有序紀錄核對和 19 次 SQLite 完整性檢查全過。
- 再從 sandwich-master 與 nestor 的唯讀副本只複製三份日誌及其分段，用 `d1e7439`、`a8875aa`、`b92b4b4`、`51461f2` 建起點索引，另以合成事件建立舊持有人與交接。共 8 組，各 12 個查詢，涵蓋種類、時間、文字、正規表示式、承諾與交接。升級前後 96/96 個回答逐位元組相同，8 組 Call、來源游標、列數和未完成承諾一致，16 次 `integrity_check` 通過。保留的舊全文索引、試作版索引與獨立 peer 索引 SHA-256 都沒變。兩份資料的帳本分別有 58,961 與 36,841 筆，未完成承諾各 31 與 24 筆。
- 另在每次換版前用原版本的 `rotateJournal` 輪替帳本，測試同日多個分段與空活動檔。兩條順序分別為 53 → 54 → 55 → 54 → 53 → 55 → 53 → 54 → 55 及 55 → 54 → 53 → 55 → 54 → 55 → 53 → 55。15 次輪替、17/17 次啟動、34/34 次查詢、341 筆有序紀錄核對與 31 次完整性檢查通過。兩份索引未出現錯誤隔離或非預期替換。
- 額外併發測試讓四個 Bun 程序同時起跑，兩個先執行 `Journal.peerTurn`，兩個先開 `LaneHistory`，各自核對 1,024 筆帳本與歷史 Call。空索引和損壞索引各試跑 10 組再各跑 100 組，共 880/880 程序成功。220 份索引檢查完整性通過，各有一個正確的游標。110 份損壞檔都恰好隔離一次，空索引沒有被隔離。
- 獨立執行 `test-fixtures/history-reads.ts` 以超過 2 MiB 的合成歷史檢查開機後的讀取量。8 項均在 65,536 bytes 上限內。`lastRunFresh`、`openedBy`、`listLanes`、`restoreLines` 均為 0，`handBackBlock` 與 `ledgerQueryTool` 各 127，`savedMainCall` 96，追加後 391 bytes。此計數僅涵蓋四類 JSONL 檔案的同步讀取，未計 SQLite 內部 I/O。
- 另讓 1.59.54 建立的 v2 索引持有寫入鎖。1.59.55 等待 5,008 ms 後警告一次，還原三列狀態，沒有新增半套資料表。解鎖後再取回原始 Call、回覆引用與正確游標，完整性檢查通過，沒有移動原檔。
- 上述直接回退的起點是正式版或新工作區。`51461f2` 是未部署的試作版，曾把位移表寫到舊檔名。這類試作資料可升級讀入。本版不改寫該舊檔，不能替已被試作版轉換的索引恢復 1.59.53 的全文欄位。

### 初跑與修正

前兩次全庫在測試環境調整期間執行。第一次有 13 個 tmux 相關失敗，部分測試檔在初始化時停止，因而少收集 26 項。兩次各有 36 個 codex-runner 失敗，原因是模擬檔案的存在檢查、連結及背景程序管理不完整。修正本機隔離程序後，tmux、畫面、合成身分相關 5 檔 18/18 通過，codex-runner 53/53 通過。這些設定僅供本輪驗證。最初的 pull 對照在解壓時就被本機限制擋下，修正測試環境的檔案存取判斷後才完成三次比對。

第一次另有 1 項 take 清理失敗。101 個訊息經兩頁取得並按 100 + 1 領件後，清理程序有機會在 daemon 追加較長的 `state.jsonl` 列途中解析到半列。`59dbe5d` 只在清理輪詢時等換行，停止寫入程序後再解析一次完整檔案。原有領件、每批上限與 ID 集合斷言均保留，正式程式沒有更動。

在臨時副本讓清理的第一次讀取多出半列，修正前出現相同的 `Unterminated string`，修正後通過。永久半列和已換行的錯誤 JSON 兩個反例都仍會失敗。另嘗試把「101 件都應由同一個 worker 完成」當成檢查，該假設不成立。這個替身只回覆一次，查本版與 `51461f2` 的逐件回報均見 101 筆 `in_session`、1 筆 `completed`、100 筆 `reassigned`。未將這個額外條件納入驗收。

### 15 分鐘記憶體重播

沿用第三輪的 Linux 重播程式，對照版換成 `git archive b92b4b4`。每輪從唯讀 `~/memprobe/` 取新的 sandwich-master 和 nestor 副本。每組兩版同時執行，純 OS 四輪交替啟動順序。另跑一輪不帶 `--os-only` 的 profiler，在第 2 與 12 分鐘擷取 JSC heap，分開計算。

```sh
LANES_WAKE_DECIDE='*' bun --no-env-file plugins/telegram-http/test-fixtures/mem-history-replay.ts \
  "$PLUGIN" "$COPY" "$NEW_OUTPUT" "$AGENT" --os-only
```

每個程序從 0 至 900 秒每 10 秒取樣一次，得到 91 點，共 20 個程序、1,820 點，swap 均為 0。逐程序核對 45 次 mesh、45 次 lane、45 筆新增帳本 action、181 次 hook、8 次帳本查詢、3 次 closed 清單、1 筆 thread 事件，以及各 45 個 `decided_by=new` 的 `wake:mail`、spawn、exit。10 組的歸檔 SHA-256 逐對相同，40 個 v2 和歸檔索引皆為 WAL，且通過 `integrity_check`。sandwich-master 歸檔 2,515 lane、1,978 thread，nestor 歸檔 1,134 lane、728 thread。

下表箭頭由 1.59.54 指向 1.59.55。容量與差值為 MiB，左右欄和差值各自四捨五入。末段中位數與斜率取 610–900 秒的 30 點。全程斜率取 10–900 秒，兩者均以最小平方法估算，單位為 MiB/min。峰值為每 10 秒取樣的最高值。

| 副本 | 量測 | RSS 末段中位 | RSS 峰值 | PSS 末段中位 | private 末段中位 | RSS 末段斜率 | RSS 全程斜率 | RSS 末段中位差 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| sandwich-master | 純 OS 1 | 143.99 → 146.34 | 145.23 → 147.68 | 96.36 → 98.73 | 95.82 → 98.19 | 0.28 → 0.21 | 0.65 → 0.69 | +2.34 |
| sandwich-master | 純 OS 2 | 145.52 → 146.26 | 146.55 → 149.22 | 98.06 → 98.81 | 97.44 → 98.15 | 0.33 → 0.47 | 0.64 → 0.70 | +0.74 |
| sandwich-master | 純 OS 3 | 144.50 → 146.31 | 146.46 → 148.68 | 97.07 → 99.00 | 96.39 → 98.26 | 0.31 → 0.35 | 0.68 → 0.69 | +1.80 |
| sandwich-master | 純 OS 4 | 145.01 → 145.24 | 146.98 → 147.25 | 97.88 → 97.88 | 96.96 → 97.14 | 0.32 → 0.29 | 0.73 → 0.74 | +0.23 |
| sandwich-master | 含快照 | 158.22 → 156.84 | 160.99 → 160.04 | 111.09 → 109.38 | 110.41 → 108.67 | 1.90 → 2.00 | 1.36 → 1.38 | -1.39 |
| nestor | 純 OS 1 | 134.57 → 134.12 | 138.82 → 137.59 | 86.99 → 86.46 | 86.41 → 85.92 | -0.22 → -0.36 | 0.64 → 0.68 | -0.44 |
| nestor | 純 OS 2 | 133.91 → 134.83 | 137.70 → 137.78 | 86.41 → 87.33 | 85.79 → 86.71 | -0.20 → 0.16 | 0.61 → 0.58 | +0.92 |
| nestor | 純 OS 3 | 134.49 → 134.77 | 137.90 → 138.17 | 87.16 → 87.33 | 86.33 → 86.61 | -0.29 → -0.10 | 0.67 → 0.58 | +0.27 |
| nestor | 純 OS 4 | 134.17 → 134.04 | 138.88 → 137.08 | 86.79 → 86.46 | 86.05 → 85.80 | -0.39 → -0.18 | 0.71 → 0.64 | -0.13 |
| nestor | 含快照 | 144.99 → 145.38 | 146.79 → 149.06 | 97.40 → 97.86 | 96.73 → 97.20 | 1.12 → 1.65 | 1.24 → 1.18 | +0.39 |

**純 OS 八組的末段 RSS 中位數平均增加 0.72 MiB，全程平均斜率從 0.6664 變成 0.6639 MiB/min。** 首末五分鐘中位數的差平均從 6.80 變成 6.83 MiB，末五分鐘斜率平均從 0.018 變成 0.105 MiB/min。兩份資料的方向不同。

- sandwich-master 末段 RSS 中位數平均從 144.76 增至 146.04 MiB，差 1.28 MiB，全程平均斜率 0.676 → 0.705 MiB/min。單組最大差值 +2.34 MiB（+1.63%）。
- nestor 末段 RSS 中位數平均從 134.29 增至 134.44 MiB，差 0.16 MiB，全程平均斜率 0.657 → 0.623 MiB/min。單組差值 −0.44 至 +0.92 MiB。
- 快照輪的 heap 末段中位數分別為 29.50 → 28.88、26.20 → 26.50 MiB。第 12 分鐘物件數分別為 243,844 → 245,702、202,054 → 199,456。
- 兩版皆只在開機整讀 `state.json` 一次，分別為 15,252,586 與 8,955,623 bytes。`ledger.jsonl`、`lanes.jsonl`、`routing.jsonl`、`state.jsonl` 和 UUID transcript 的 `readFileSync` 整讀均為 0。16,384 字元以上的 JSON 序列化只出現在 sandwich-master 的 3 次 SSE，每版共 64,737 bytes。未計入分塊、子程序和 SQLite 內部 I/O。

### 30 分鐘加測

因純 OS 第一組的 sandwich-master 末段差值超過上輪觀察範圍，另取新副本，同一條命令加上 `--minutes=30`。這輪獨立呈現。四個程序各 181 點，共 724 點，swap 均為 0。每個程序完成 90 次 mesh、90 次 lane、90 筆帳本 action、361 次 hook、15 次帳本查詢、6 次 closed 清單及 1 筆 thread 事件。日誌各有 90 筆新規則的喚醒、spawn 與 exit。兩對歸檔的 SHA-256 各自一致，8 個 SQLite 索引均在 WAL 模式且完整性正常。這輪啟動時 sandwich-master 歸檔 2,522 lane、1,985 thread，nestor 歸檔 1,134 lane、728 thread。

RSS 為第 610–900 秒和 1,510–1,800 秒的中位數，單位 MiB。前後半段斜率各用 90 點，最後一欄使用第 10–1,800 秒共 180 點，單位 MiB/min。箭頭由 1.59.54 指向 1.59.55。

| 副本 | RSS 15 分 | 差值 | RSS 30 分 | 差值 | 前半段斜率 | 後半段斜率 | 全程斜率 |
|---|---:|---:|---:|---:|---:|---:|---:|
| sandwich-master | 143.55 → 146.25 | +2.70 | 147.70 → 150.22 | +2.52 | 0.637 → 0.724 | 0.151 → 0.178 | 0.425 → 0.482 |
| nestor | 132.05 → 133.66 | +1.61 | 136.54 → 137.69 | +1.15 | 0.476 → 0.496 | 0.297 → 0.276 | 0.372 → 0.357 |

兩個副本在第 30 分鐘的差距都小於第 15 分鐘。兩組全程平均斜率 0.3984 → 0.4196 MiB/min，後 15 分鐘的平均斜率 0.2238 → 0.2269 MiB/min。sandwich-master 的末段 RSS 增加 1.71%，其全程與後半段斜率也高於 1.59.54。nestor 增加 0.84%，後半段和全程斜率較低。30 分鐘各一組的樣本不足以推論更長時間的走勢。

### 歷史 Call 連續重送查詢

在 1.59.55 另用 600 個回合、8 個重複使用的 main ID、8,000 列 wake 生成狀態日誌。每秒以投遞 ID 呼叫一次 `savedMainCall`，每 10 秒追加一筆 main 和一筆 wake。15 分鐘共 900/900 次取得提交時的 Call 和原回覆引用。90 批追加後日誌從 10,558,320 增至 10,684,041 bytes，游標等於檔長。SQLite 完整性檢查通過，WAL 寫回後主檔 794,624 bytes，`peer_change` 有 8,070 列，不含 wake。91 個取樣點的 swap 皆為 0。三段五分鐘的 RSS 中位數依次為 86.61 / 86.57 / 86.63 MiB，private 為 45.80 / 45.72 / 45.66 MiB。這組只驗證本機歷史查詢，未送出任何實際回覆。

### 本輪跑不了的與限制

- 11 項測試依環境條件略過。其中 8 項需要 Chiron 的標註畫面、舊紀錄、JCS 或 Python 檢查器，2 項需要 Genesis 時鐘 shim，1 項需要 macOS launchd 與 lsof。
- 重播使用 Linux 本機副本、模擬工作程序與本機 spool，部分測試同時進行。未量測正式主機、實際流量、macOS physical footprint 或日級記憶體變化。副本、原始測試日誌和快照均未提交。

### 待負責人決定

**發版前請確認是否接受本輪 sandwich-master 的記憶體結果。** 上輪已接受的情況是末段 RSS 增加 0.3–1.8 MiB 且成長斜率較低。本輪 15 分鐘純 OS 配對整體平均在這個範圍，個別配對有超出。30 分鐘的 sandwich-master 末段高出 2.52 MiB，全程斜率也高出 0.057 MiB/min，需另行判斷。

切換順序已確認。1.59.55 在全隊上線後，Chiron 與 lab-relay 才換版，由 Sonn 和 Chiron 協調。本次沒有執行推送、換版或部署。

## 第三輪 · Call 17922 · telegram-http 1.59.55

`0f2f702` 合併 `origin/sonn/rel-1554` 的 `bbd42f1`，保留 1.59.54 的六項記憶體修正、工具格式與啟動提示，以及 Chiron 的 take 路徑。正式程式定版於 `a0a2698`。兩個版本欄都是 1.59.55。只在 `codex/v2-into-main` 本機提交，推送交給 runner，未部署。

### 本輪跑過的測試

Linux、Bun 1.4.2，依兩個 `bun.lock` 從本機快取準備相依套件。全庫從 repo 根目錄同時收集 Telegram 與 Discord。各專項從 `plugins/telegram-http` 執行，項目有重疊。測試使用獨立 HOME、私有 tmux socket、127.0.0.1 替身。限制測試程序及其子程序的連線，禁止開啟指定憑證檔，原測試用到指定檔名時，以記憶體中的合成資料代替。所有專案改動與重播副本都在 repo 內。既有的 WO-215 與 codex-runner 測試用固定的短路徑在 `/tmp` 建立臨時目錄，測完自行清理。未用測試台、正式機、外部服務或模型。

定版全庫在 `5b0abf9` 執行 `bun test --no-env-file --parallel=5 --preload ./plugins/telegram-http/test-preload.ts`。共收集 3,115 項。另開三個不帶 `--parallel` 的程序重跑，前兩組逐檔指定路徑並使用相同 preload，第三組是 take 專套。用 `git ls-files '*test.ts'` 核對，兩種跑法都涵蓋全部 310 個檔案，三組之間無重疊。兩次初跑的失敗原因詳見「首兩次全庫與修正」。各列含重複驗證，請勿加總。

| 範圍 | 檔案 | 通過 | 失敗 | 略過 | 斷言 | 耗時 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 全庫，第一次，修正前 | 310 | 3,101 | 3 | 11 | 26,150 | 1,888.51 s |
| 全庫，第二次，離線模型 fixture 修正前 | 310 | 3,103 | 1 | 11 | 26,167 | 1,919.12 s |
| **定版全庫** | **310** | **3,104** | **0** | **11** | **26,174** | **686.44 s** |
| 重跑第一組 | 137 | 1,174 | 0 | 4 | 10,666 | 612.26 s |
| 重跑第二組 | 170 | 1,537 | 0 | 7 | 12,043 | 598.04 s |
| 重跑第三組 `onsen-take*.test.ts` | 3 | 393 | 0 | 0 | 3,466 | 693.68 s |
| 五輸入 pull 對照 1.59.54，3 次 | 1 | 3 | 0 | 0 | 183 | 每次 11.39–11.45 s |
| B2，定版最後 10 次 | 1 | 10 | 0 | 0 | 220 | 共 1,112.17 s |
| 1.59.54 六項回歸及索引升級 | 4 | 22 | 0 | 0 | 132 | 2.06 s |
| 三個寫入版本各自回退至 1.59.52 | 1 | 9 | 0 | 0 | 63 | 每版 0.383–0.386 s |
| 歸檔與 peer 重送 | 2 | 11 | 0 | 0 | 67 | 0.781 s |
| topic 與 thread | 11 | 82 | 0 | 0 | 592 | 30.52 s |
| watch 與 Onsen 文字格式 | 2 | 12 | 0 | 0 | 104 | 1.326 s |
| `LANES_JOURNAL_MAX_BYTES=256` 的兩組 digest | 2 | 13 | 0 | 0 | 212 | 0.703 s |

- 五輸入對照在 `499bfc5` 改用 `git archive bbd42f1`。每次分別啟動兩版的 Telegram 和 inbox daemon。adam 用 pull，lab-relay 設為 take。mail、Call、Joey 訊息、`/clear`、`/model sonnet` 的 3 則 MCP 通知與 metadata、2 個 pane 指令、5 個依序 ACK、8 筆交付事實和控制回覆一致，沒有讀取 Items。比對時排除時戳、獨立心跳及輪詢時點，將自動產生的 ID 對應成固定值，保留去重關係。
- B2 共 13 次全數通過，表中採正式程式定版後的最後 10 次。每次新開程序，執行 `bun test --no-env-file -t "idle ticks deliver each due" ./lanes-open-work-stop.test.ts`。每次只選 1 項，過濾 19 項，涵蓋同時到期、改期和 daemon 崩潰重開後的去重。
- 1.59.54 回歸使用 `lanes-unarchive`、`lanes-index`、`lanes-state-file`、`lanes-history`。涵蓋離線回退、SQLite 讀者競爭、損壞索引保留與重建、交錯列舉、thread 同步、壓縮、失效位移與存檔復原。本輪保留雙方全部斷言意圖。重建測試改刪共用衍生索引，pull 比對改用新基準。前兩輪的測試取捨仍列於下方。
- 跨版本回退另以 `LANES_15953_DIR` 分別指定 `a8875aa`、`bbd42f1` 與工作樹，`LANES_15952_DIR` 指定 `657b03b`。每次由選定寫入版歸檔與輪替，連跑兩次回退，再由 1.59.52 讀回 topic、thread、路由、帳本與承諾。
- 兩份 manifest 均為 1.59.55。`bun build --no-env-file --target=bun server.ts` 指定暫存輸出目錄成功，450 模組、3.72 MB。將本機分支與起點 SHA 送進 `tools/pre-push`，408 個 canary 缺少 0 個，沒有執行推送。

### 共用索引與升級

`LANES_DIR/journal-index.sqlite` 使用 WAL 和 5 秒 busy timeout。帳本依原始段落的位移和長度讀取，套用跨段更正後再核對 `refs.summary_item`。精確命中的批次原件可取回全文，41 筆較新的提及不會將它擠掉。一般文字與正規表示式搜尋仍可能逐筆檢查全部候選列。

舊全文索引只重建帳本表與它的游標。1.59.54 的位移索引直接沿用。舊 take 的 `state.jsonl.peer.sqlite` 留在原處，新表 `peer_change` 與 `peer_cursor` 由工作區索引初始化，take 開機時逐行讀入 `TELEGRAM_STATE_DIR/lanes/state.jsonl` 更新內容。重送按提交時間篩選、按位移取欄位，完整列和游標一起提交。索引寫入中斷時，開機從已套用列的下一個位元組繼續，重送須等證據可取才會判定持有人。

在隔離的資料夾只複製三種日誌。分別以 `d1e7439`、`a8875aa`、`bbd42f1` 舊程式建索引，另放合成的 Call、投遞與持有人變更。舊 take 先建立自己的獨立索引。升級後，六組 SQLite `integrity_check`、來源游標、舊 Call 歸屬和新狀態均符合。每組對照 12 個查詢，含時間、文字、承諾、找不到結果及交接，回應逐一比對共 72/72 相同。

| 副本 | life / route / ledger 筆數 | 1.59.53 或舊 take 升級前 → 後，bytes | 1.59.54 升級前 → 後，bytes |
|---|---:|---:|---:|
| sandwich-master | 13,159 / 14,321 / 58,961 | 57,745,408 → 12,472,320 | 12,562,432 → 12,578,816 |
| nestor | 6,000 / 6,076 / 36,841 | 33,320,960 → 6,287,360 | 6,320,128 → 6,336,512 |

另以本機臨時程式讓 4 個程序同時升級同一份 1,024 列舊帳本，共 10 組。40/40 次均讀到正確的帳本與提交回合，各組只有一份 Call 游標，沒有誤移至 `.bad-*`。另以寫入交易持鎖，等待 5,005 ms 後，開機回報一次警告並完成狀態還原，解鎖後可取回原持有人。

以 `test-fixtures/history-reads.ts` 的 2 MiB 以上合成歷史驗證暖機後來源日誌讀量。每次上限 65,536 bytes，SQLite 內部 I/O 另計。`lastRunFresh`、`openedBy`、`listLanes`、`restoreLines` 各 0，`handBackBlock`、`ledgerQueryTool` 各 127，`savedMainCall` 96，追加後 391 bytes。

### 首兩次全庫與修正

修正前兩次都從 repo 根目錄執行 `bun test --no-env-file --preload ./plugins/telegram-http/test-preload.ts`。第一輪的 `/clear` 和 WO-215 `/resume` 遇到私有 tmux socket 路徑問題。隔離腳本補建目錄並指定短的私有 socket 後，包含 `/clear`、螢幕與 daemon 的 6 個檔案 106/106 通過（818 個斷言），WO-215 單跑 1/1 通過（8 個斷言），這兩項在第二次全庫也都通過。修正後全庫採上表兩種跑法，沒有再用單一程序依序跑完 310 檔。

另外兩個失敗都在臨時副本驗證過觸發條件，以下列出本輪所有額外調整的驗收案例。正式程式的通知連線和等待期限都沒修改。

- 第一次的 take 晚到 GET 在 `unknown PID` 失去主線連線。原測試單獨開 16 個程序均通過。把 `d1e7439` 的測試改在首次看到主線連線後執行一次 `Bun.gc(true)` 並等 50 ms，none、other PID、unknown PID 三種情況都掉了一條連線，0/3 通過。測試原先只保留 AbortController，未讀的 SSE 回應可被回收。`bfcbf6d` 保留回應到清理，並新增等待 1.4 秒後主線仍連線的斷言。相同強制 GC 條件 3/3 通過，正常單跑也 3/3，共 62 個斷言。前兩次 take 專套原本也各通過 393 項、3,463 個斷言。
- 第二次的離線模型選擇 `shell` 只收到最後的覆信。原 fixture 的等待期限 5 ms，比自身的 10 ms 輪詢間隔短，第一次讀畫面就可能用完時間。副本模擬讀畫面耗時 12 ms，原版的 shell 和首次讀取時斷線或更換 PID 兩項失敗，未註冊和失效註冊兩項通過。`5b0abf9` 把這組案例的等待時間設為 100 ms。相同延遲下 4/4 通過，正常單跑也 4/4，各 31 個斷言，仍逐一核對通知、結果、覆寫值、重開和送鍵。

### 15 分鐘記憶體重播

從唯讀 `~/memprobe/` 逐輪複製 sandwich-master 與 nestor 的車道資料到新的私有目錄。兩版共用這次的 driver 和 profiler，依賴相同。對照版取自 `git archive bbd42f1`。每組兩版同期啟動，純 OS 兩輪對調先後，部分測試同時執行。使用實際 daemon、127.0.0.1 上的 Bot API 替身、模擬工作程序及本機 Onsen spool。未提交輸入、輸出或快照。

```sh
LANES_WAKE_DECIDE='*' bun --no-env-file plugins/telegram-http/test-fixtures/mem-history-replay.ts \
  "$PLUGIN" "$COPY" "$NEW_OUTPUT" "$AGENT" --os-only
```

拿掉 `--os-only` 會計數檔案讀取、JSON 解析與大型序列化，並在第 2、12 分鐘擷取 JSC heap。各程序 0 至 900 秒每 10 秒取樣一次，共 91 點。每組都核對 45 次 mesh、45 次 lane、45 筆 ledger action、181 次 hook、8 次帳本查詢、3 次 closed 清單、1 筆 thread 事件。日誌亦逐一確認 45 個 `decided_by=new` 的 `wake:mail`、各 45 個 spawn 和 exit。

下表比較定版與 1.59.54，箭頭由 1.59.54 指向 1.59.55。容量單位 MiB，末五分鐘中位數及最小平方法斜率均使用第 610 至 900 秒的 30 點，斜率單位 MiB/min。高峰只計取樣時刻。快照輪的第二次快照落在最後五分鐘內。

| 副本 | 量測 | RSS 末段中位 | RSS 峰值 | PSS 末段中位 | private 末段中位 | RSS 末段斜率 | RSS 10–900 秒斜率 |
|---|---|---:|---:|---:|---:|---:|---:|
| sandwich-master | 純 OS ① | 146.19 → 146.91 | 149.19 → 149.20 | 99.00 → 99.60 | 98.13 → 98.76 | +0.39 → +0.25 | +0.70 → +0.68 |
| sandwich-master | 純 OS ② | 144.53 → 146.33 | 146.38 → 148.96 | 97.24 → 99.23 | 96.44 → 98.39 | +0.31 → +0.46 | +0.64 → +0.66 |
| sandwich-master | 含快照 | 156.53 → 159.66 | 159.23 → 162.49 | 109.29 → 112.52 | 108.29 → 111.56 | +1.66 → +1.93 | +1.35 → +1.40 |
| nestor | 純 OS ① | 134.11 → 134.41 | 142.08 → 137.95 | 86.83 → 87.26 | 85.99 → 86.39 | -0.25 → -0.10 | +0.63 → +0.56 |
| nestor | 純 OS ② | 133.17 → 133.86 | 137.29 → 137.89 | 85.87 → 86.49 | 85.07 → 85.64 | -0.17 → -0.25 | +0.62 → +0.63 |
| nestor | 含快照 | 144.46 → 146.25 | 146.18 → 150.78 | 97.07 → 99.11 | 96.21 → 98.25 | +1.60 → +1.48 | +1.16 → +1.34 |

**純 OS 沒有觀察到舊版的持續成長型態，末段用量略高。** 四組配對的首五分鐘至末五分鐘 RSS 中位數增量平均從 6.55 變成 6.52 MiB，10 至 900 秒擬合斜率平均從 0.648 變成 0.632 MiB/min。末五分鐘斜率兩組較低、兩組較高，平均從 0.068 變成 0.090 MiB/min。末段中位數依表內純 OS 列的順序增加 0.72、1.81、0.30、0.68 MiB（0.22% 至 1.25%，差值由未取整資料計算）。若要求每一輪 RSS 都不高於 1.59.54，這批樣本未達到該條件。

- 定版共 12 個程序、1,092 個取樣點，swap 均為 0。每組兩版的歸檔 SHA-256 相同。sandwich-master 兩輪純 OS 和快照輪的 lane / thread 數依序為 2,498 / 1,964、2,505 / 1,970 和 2,499 / 1,965。不同時間啟動會改變達七天門檻的資料。nestor 各輪均為 1,133 / 728。兩份資料的 life / ledger / route 各有 13,204 / 59,006 / 14,366 和 6,045 / 36,886 / 6,121 列。24 個 SQLite 索引均為 WAL 且通過 `integrity_check`。
- 含快照輪的 RSS 末段中位數分別增加 3.13 和 1.79 MiB。第 730 至 900 秒的 RSS 斜率在 sandwich-master 為 +0.05 → −0.13，nestor 為 −0.06 → −1.00 MiB/min。兩組的 heap 末段中位數分別為 29.50 → 29.89 和 26.23 → 26.38 MiB。第 12 分鐘快照的物件數分別為 244,360 → 241,019 和 202,273 → 199,763。
- 兩版的 profiler 對 `state.json` 均只記到開機整讀 1 次，sandwich-master 為 15,252,586 bytes，nestor 為 8,955,623 bytes。`ledger.jsonl`、`lanes.jsonl`、`routing.jsonl`、`state.jsonl` 和 UUID transcript 的 `readFileSync` 整讀均為 0。JSON 序列化達 16,384 字元的只有 sandwich-master 的 3 次 SSE 輸出，各版合計 64,737 bytes。這些計數未涵蓋分塊、SQLite 或子程序 I/O。
- 在調整交易回傳型別前也用 `0dca543` 跑過 8 個程序、一輪純 OS 和一輪快照，每個均完成同樣流量、91 點、swap 0。兩份資料的純 OS 末段中位差依序為 +0.11、+0.22 MiB，含快照為 +1.10、−1.04 MiB。這輪未混入定版統計。

另在 `0dca543` 用合成狀態日誌、600 個回合、8 個重複使用的 main ID 與 8,000 列 wake 跑 15 分鐘。每秒用投遞 ID 查詢 `savedMainCall`，每十秒附加 main 和 wake。900/900 次都取得提交時的 Call 和 BTCC 引用。90 批追加後游標等於檔長，SQLite 完整性通過，索引沒有 wake 列。原始日誌 10,130,430 → 10,239,060 bytes，索引 700,416 → 720,896 bytes。三段各五分鐘 RSS 中位為 82.20 / 82.03 / 82.51 MiB，private 為 42.10 / 41.89 / 42.18 MiB，swap 為 0。這組量測獨立於上述 daemon 重播。

### 本輪跑不了的與限制

- 全庫自行略過 11 項。其中 8 項需要 Chiron 的螢幕標註、舊紀錄、JCS 或 Python 驗證器，2 項需要 Genesis 時鐘 shim，1 項需要 macOS launchd 和 lsof。
- 額外執行 TypeScript 5.6.3 的 `--noEmit --strict --skipLibCheck`，使用快取的 `@types/bun` 1.1.13、`bun-types` 1.1.34、`@types/node` 25.3.5。索引、日誌、狀態、peer、重播 driver 和索引測試 6 檔通過。擴大至 `lanes.ts`、`children-daemon.ts`、`watch-work.ts`、`model-transcript.ts`、`tools/wake-replay.ts` 和相依檔後未全綠。`d1e7439`、`bbd42f1`、本版均為 29 項，忽略行號後本版與起點的檔案、錯誤碼、訊息和各項次數一致。新增的交易回傳型別問題已在 `a0a2698` 修正。
- Linux 本機重播只涵蓋這批流量與 15 分鐘觀察窗。未量測正式主機、macOS physical footprint、長期 swap 或正式流量。take 的領件、回覆和歷史查詢以專套及合成資料另驗。

### 待負責人決定

本次未指定 RSS 絕對差值的容許範圍，請負責人按實測差值確認發版判準。Chiron 和 lab-relay 切換到共用版本的排程與部署由負責人安排。

## 第二輪 · Call 17882 · telegram-http 1.59.55

Sonn 已決定以合併分支隨附的全庫測試、1.59.53 五輸入對照、take 專套、B2 十次與 canary 為準。本輪在 `1fe76e4` 合併 `origin/main` 的 `a8875aa`。版本 1.59.54 由 Sonn 另行整合。沒有部署，分支交由 runner 推送。

### 本輪跑過的測試

使用 Linux、Bun 1.4.2 與本機快取依賴。每次收集 3,097 項，略過數已計入。相較 Call 17820，本機可執行 Claude CLI，兩個只用測試資料及 loopback 的 SessionStart 案例均通過。兩次全庫都在 repo 根目錄開單一 Bun 程序，同時收集 Telegram 與 Discord，指令為 `bun test --no-env-file --preload ./plugins/telegram-http/test-preload.ts`。各專項從 `plugins/telegram-http` 跑，彼此有重疊，表中各列不相加。

| 範圍 | 檔案 | 通過 | 失敗 | 略過 | 斷言 | 耗時 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 全庫，WO-165 fixture 修正前 | 308 | 3,085 | 1 | 11 | 26,064 | 1,905.83 s |
| 全庫，修正後 | 308 | 3,086 | 0 | 11 | 26,064 | 1,908.79 s |
| `onsen-take*.test.ts` | 3 | 393 | 0 | 0 | 3,463 | 693.97 s |
| `onsen-pull-comparison.test.ts`，三次 | 1 | 3 | 0 | 0 | 3 × 61 | 11.38–11.44 s／次 |
| B2，十次 | 1 | 10 | 0 | 0 | 10 × 22 | 111.14–111.27 s／次 |
| `lanes-history`、`lanes-archive`、`peer-results` | 3 | 14 | 0 | 0 | 81 | 0.949 s |
| `onsen-status-wo165` 修正後 | 1 | 6 | 0 | 0 | 89 | 4.88 s |

- 每次五輸入對照都用 `git archive a8875aa` 啟動 1.59.53 與工作樹各自的 Telegram 及 inbox daemon。adam 保持 pull，另設 lab-relay 為 take。mail、Call、Joey 訊息、`/clear`、`/model sonnet` 的 3 則 MCP 通知與 metadata、2 個 pane 指令、5 個順序 ACK、8 筆交付事實及控制回覆一致。沒有讀取 Items。排除獨立心跳、輪詢時點、時戳與自動產生的 ID，保留去重關係。
- B2 每次另起程序，執行 `bun test --no-env-file -t "idle ticks deliver each due" ./lanes-open-work-stop.test.ts`。每次選中 1 項、過濾 19 項，包含 daemon 崩潰後去重與改期。十次共 1,111.98 秒。另有一次起跑確認，未計入十次。
- 本機以本分支兩個 SHA 餵給 `tools/pre-push`，408 項 canary，缺少 0。`bun build --no-env-file --target=bun server.ts` 搭配暫存輸出目錄成功，449 個模組，3.71 MB。兩個版本欄均為 1.59.55。
- 第一輪 Call 17820 偶發的 `other PID` 此次在 take 專套通過，獨立開程序 8/8 通過，160 個斷言。`settled 59` 續接專測 20/20，120 個斷言。

#### 全庫與個別重試的差別

本輪第一次全庫的 WO-165 在取消 session 綁定後選到 `new-session.jsonl`。測試把兩個 transcript 的內容時間分開，卻沒有控制 `newestJsonl` 所比較的檔案 mtime。同一批連續寫入可能同時落在相同的檔案系統時刻。分開啟動 12 次，`1fe76e4`、`a8875aa`、合併版分別重現 3、4、2 次。`95c9242` 讓測試中的 `other.jsonl` 明確晚一秒，原來的 7 個斷言與正式選檔邏輯全數保留。修後獨立程序 20/20，140 個斷言。另嘗試過 `--rerun-each 20`，preload 首次結束即清除暫存目錄，三版都在後 19 次起跑遇到 ENOENT，因此上列比較全用新程序。

測試用獨立 HOME、短路徑 tmux socket、本機替身及空白環境設定。限制子程序只連 127.0.0.1，禁止開啟指定憑證路徑。測試自己產生的模擬憑證透過隔離的記憶體檔處理。初次試跑遇過 tmux 路徑過長、子程序回收時序，調整本機測試執行環境後四檔合跑 68 通過、0 失敗、451 個斷言。大檔探針開發時曾因合成回合的時間順序失敗，明確控制其時間後結果見上表。

### 合併與讀取範圍

`cdc7545` 合入 1.59.53。兩個文字衝突檔為 `lanes.ts` 與 `lanes-digest.ts`。保留主件先領、交付歸屬、回覆及關閉時的持久化順序。模式切換重排定時器，繼續檢查卡住的工作。開機與每小時歸檔照跑。flood 僅在有異動時存檔，take 沿用自己的節奏。若原車道缺失，先確認領件再交回，避免替別人的件寫結果。

| 路徑 | 本輪處理與限制 |
| --- | --- |
| `restoreLines` | 一般開機折疊與每次更新只替 main 尚在等待的 resume key 留下文字。舊 ACK 缺原句時先查已折疊的收據，再查當初 POST 的文字。移除、撤回或取代就釋放，無第二次開檔。 |
| `savedMainCall` | take 開機沿用同一次 `lanes/state.jsonl` 的 64 KiB 分塊讀取。`state.jsonl.peer.sqlite` 是權限 0600 的衍生索引，用於查 main 註冊、回合、持有憑據、訊息與事件引用。先過濾 `ts <= 提交時間`，各欄再按檔案位移取最後值，保留同毫秒、時鐘回撥與 null 清欄。重送只查當時回合及被引用的訊息，避免把後來的持有人當成原持有人。 |
| 索引恢復 | 重用前核對檔案身分、長度、時間與游標前最多 96 bytes。按完整換行提交游標，再讀追加內容。未完列等補齊，缺憑據或壞列不猜持有人。無開機索引時首查、刪除索引或來源替換時需分塊重建一次。開機仍需讀過日誌，暫存量也受最大單列與在用狀態影響。 |
| `ledger.jsonl`、`lanes.jsonl`、`routing.jsonl` | 沿用 1.59.53 輪替、增量索引與查詢。摘要引用精確符合 `refs.summary_item` 時，優先於一般提及且可取回更正後全文。先比對才取最新 30 筆，避免舊原件被擠掉。全文搜尋仍會逐筆走訪符合範圍的索引列。 |
| `state.json`、歸檔 | 保留分列存檔。核對 `git diff -U0 a8875aa`，v2 的路由、關閉、承諾、self、工具與回條按 ID 取 lane/thread 均用 `laneById`、`threadById`、`laneSummary`、`threadMetadata`，新增直接 `S.lanes` 或 `S.threads` 存取為 0。驗證舊 thread 與僅帶 lane ID 的 self Item 均回到原 session。1.59.53 原有 `children-daemon` 在沒有記憶體表時，仍會按檔案版本變化重讀 state。 |
| Transcript | `keepwarm-local` 取尾端最多 4,000,000 bytes。roamer 的 `TurnWatch` 從記錄位移前最多 1 MiB 開始，每次最多取 4 MiB。模型辨識最遠 8 MiB，判別 claim 後是否真正輸出最遠 64 MiB。另核對新增的檔案讀取是本機設定、游標、收據與拒絕或排程記錄，沒有新增週期性整讀上述歷史檔的路徑。 |

合成大檔測試把原件放在 2 MiB 以上歷史的前端，暖機後每項上限 65,536 bytes。直接跑 `test-fixtures/history-reads.ts` 所量的 `lastRunFresh`、`handBackBlock`、`openedBy`、`listLanes`、`ledgerQueryTool`、`restoreLines` 各讀 0 bytes，`savedMainCall` 讀 96 bytes，追加後再查讀 391 bytes。這是來源日誌讀取量，不含 SQLite 內部 I/O。

另以臨時腳本產生 12,200 列、9,764,655 bytes 的日誌，包含 600 回合、重用代號、同毫秒、回撥、清欄及 8,000 列額外 wake。在 1,000 個時間點逐一比對索引與按原順序的欄位合併，main、msg 和 event 全部相符。SQLite 完整性檢查通過，測試索引 946,176 bytes，沒有收錄 wake 列。

再用這份合成歷史獨立跑 15 分鐘，先用 `Journal.load(true)` 建索引，再每秒用 `savedMainCall` 查一個舊投遞 ID，每 10 秒附加一筆當前 main 和一筆 wake。900 次都取得原持有人當時的 Call ID 與 BTCC 引文，90 批追加後索引游標等於檔長，SQLite 完整性檢查通過。每 10 秒取樣，以三段各 30 點比較（排除第 0 秒），RSS 中位 76.69／76.79／76.92 MiB，private 中位 36.24／36.31／36.44 MiB，swap 為 0。來源從 9,764,655 增至 9,874,626 bytes，衍生索引從 946,176 增至 970,752 bytes。這是重送函式的獨立量測，未加進下方的 daemon 數字。

### 記憶體重播

每組讓 `a8875aa` 與合併版分別從同一份唯讀輸入複製到新目錄，並行跑 15 分鐘。正式程式在 `716e698` 定版，之後都是測試和文件。兩版使用相同的本輪 driver 及 `mem-history-profile.ts`。舊 driver 寫死空字串，這次讓 `LANES_WAKE_DECIDE=*` 傳入 daemon，並將服務位址固定到 127.0.0.1。使用真實 `server.ts`、本機 Bot API 替身、模擬工作程序。輸入、追蹤檔和工作副本均未提交。

在 repo 根目錄，用 `git archive a8875aa plugins/telegram-http` 建立對照程式並提供相同依賴。下式的 PLUGIN 依次指向 1.59.53 與工作樹的 plugin 目錄。AGENT 分別為 `sandwich-master`、`nestor`，每輪使用全新 OUT。純 OS 輪加 `--os-only`，第二次對調啟動次序。

```sh
LANES_WAKE_DECIDE='*' bun --no-env-file plugins/telegram-http/test-fixtures/mem-history-replay.ts "$PLUGIN" "$HOME/memprobe/$AGENT-lanes" "$OUT" "$AGENT"
```

兩份資料 × 兩版 × 三輪，共 12 個程序各記 91 點（0 到 900 秒、間隔 10 秒），1,092 點 swap 全為 0。逐輪核對 45 次 mesh、45 次 lane、45 筆 ledger、181 次 hook、8 次帳本查詢、3 次 closed 清單。另從日誌確認 45 筆 `decided_by=new` 且 `rule=wake:mail`、45 次 spawn 與 45 次 exit。每組兩版的歸檔 SHA-256 相同。sandwich-master 前兩輪各 2,476 列，純 OS 第二輪另有 13 列的 last 跨過七天門檻，兩版同為 2,489 列。nestor 三輪各 1,131 列。兩版的 life、ledger、route 索引筆數各為 13,204／59,006／14,366 與 6,045／36,886／6,121。共 24 個 SQLite 索引通過 `quick_check`。

依 [1.59.53 的方法](../plugins/telegram-http/docs/mem-history.md)，末五分鐘取第 610 至 900 秒的 30 點。容量均為 MiB，RSS 斜率用實測時間做最小平方法擬合，單位 MiB/min。高峰僅涵蓋取樣時刻。純 OS 輪停用配置計數與 heap snapshot。

| 資料 | 量測 | 版本 | RSS 首→末 | 最高 RSS | 末 5 分 RSS 中位 | PSS 中位 | private 中位 | heap 中位 | RSS 斜率 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| sandwich-master | 含快照 | 1.59.53 | 129.16→161.71 | 164.13 | 161.44 | 114.64 | 113.60 | 32.42 | +1.03 |
| sandwich-master | 含快照 | 1.59.55 | 130.23→164.40 | 169.09 | 164.44 | 117.81 | 116.76 | 32.89 | +1.60 |
| sandwich-master | 純 OS ① | 1.59.53 | 126.24→149.40 | 151.32 | 148.36 | 101.69 | 100.65 | — | +0.49 |
| sandwich-master | 純 OS ① | 1.59.55 | 129.40→150.05 | 152.25 | 150.00 | 103.45 | 102.41 | — | +0.21 |
| sandwich-master | 純 OS ② | 1.59.53 | 129.23→149.47 | 151.46 | 147.92 | 101.45 | 100.12 | — | +0.64 |
| sandwich-master | 純 OS ② | 1.59.55 | 126.63→149.91 | 151.66 | 149.79 | 103.44 | 102.09 | — | -0.01 |
| nestor | 含快照 | 1.59.53 | 118.98→152.95 | 156.05 | 152.61 | 105.94 | 104.88 | 27.95 | +2.04 |
| nestor | 含快照 | 1.59.55 | 117.09→149.63 | 154.00 | 149.71 | 103.10 | 101.96 | 28.50 | +0.78 |
| nestor | 純 OS ① | 1.59.53 | 115.52→137.29 | 141.89 | 137.13 | 90.49 | 89.34 | — | +0.19 |
| nestor | 純 OS ① | 1.59.55 | 117.53→136.71 | 140.46 | 136.84 | 90.31 | 89.16 | — | -0.29 |
| nestor | 純 OS ② | 1.59.53 | 114.71→136.68 | 142.51 | 136.27 | 89.91 | 88.56 | — | +0.25 |
| nestor | 純 OS ② | 1.59.55 | 116.61→138.43 | 141.23 | 138.02 | 91.60 | 90.25 | — | +0.44 |

**沒有觀察到舊的反覆整檔讀取和持續成長模式。** 四組純 OS 的合併版末五分鐘 RSS 中位數相較各自對照依序相差 +1.64、+1.87、−0.29、+1.75 MiB。最大差距約 1.3%。四組斜率中三組較低，nestor 第二組高 0.19 MiB/min。合併版純 OS 的最高取樣 RSS 為 152.25 MiB。樣本有小幅常駐差異與波動，仍有正斜率的輪次，不足以推論長期零成長。

含快照輪在第 2 與第 12 分鐘擷取 JSC heap，第二次快照落在末五分鐘內。sandwich-master 的末五分鐘 RSS 中位差 +3.00 MiB，nestor −2.89 MiB。單看快照後 730–900 秒，合併版 RSS 斜率分別 −0.46、−0.12 MiB/min，對照版 +0.46、+0.34。兩張快照之間的存活物件數增幅，sandwich-master 從 1,454 變為 1,413，nestor 從 5,353 變為 4,840。

- profiler 的 `readFileSync` 計數顯示，兩版對每份 `state.json` 都只在啟動時讀 1 次，分別為 15,252,586 與 8,955,623 bytes。`ledger.jsonl`、`routing.jsonl`、`lanes.jsonl`、`state.jsonl` 和 UUID transcript 的整讀計數都為 0。分塊、索引與子程序 I/O 另計。
- 兩版 `JSON.stringify` 結果達 16,384 字元的 state 寫入均為 0。sandwich-master 唯一達門檻的是 3 次 SSE 輸出，共 64,737 bytes。nestor 無大型序列化。兩版 `JSON.parse` 輸入在 sandwich-master 均為 24,056,482 bytes，nestor 為 15,234,390 與 15,234,617 bytes。

### 本輪跑不了的與限制

- 全庫略過 11 項。8 項需要 Chiron 的螢幕標註、歷史記錄、JCS 或 Python 驗證器，2 項需要 Genesis 時鐘 shim，1 項需要 macOS 的 launchd 與 lsof。
- 額外的 `tsc --noEmit --strict` 未全綠。用快取 TypeScript 5.6.3、`@types/bun` 1.1.13、`bun-types` 1.1.34、`@types/node` 25.3.5 檢查 `lanes.ts`、`children-daemon.ts`、`watch-work.ts`、`model-transcript.ts`、`tools/wake-replay.ts` 及依賴，起點／1.59.53／本版各有 30／29／29 個診斷。按檔名、代碼與訊息排除行號後，本版各項都可在至少一個母版找到。單查 `peer-history.ts` 與重播 driver 通過。另試舊版 Node 宣告 20.12.14，各有 67／79／80 個診斷，新增一處與既有分塊讀取同類的 `Buffer` 與 `ArrayBufferView` 型別衝突。
- 未接外部服務、測試台或正式機，沒有部署。記憶體對照是 Linux 單一 daemon 的 15 分鐘樣本。重播涵蓋喚醒、日誌及查詢，take 的領件與回覆另用 daemon 測試及合成歷史驗證。這些樣本無法預測 Mac 長時間運作的總記憶體、swap 或磁碟上限。

### 負責人待定

按成員區分 pull 與 take 的驗收標準已定。本輪沒有待決的合併衝突。由 Sonn 安排另支 1.59.54 的後續整合及 Chiron、lab-relay 的上線與實機觀察時程。

### 舊斷言逐項取捨

本輪以 `a8875aa`、`1fe76e4` 的測試差異複查第一輪選擇，另與 `7905b66` 對照。下列「舊」均指各自母版的期望。附錄保留第一輪原始測項名稱與單跑結果，最後一欄指向下面的理由。相同的 fixture 影響多項時共用一條理由。表中的「保留」表示沿用該行為，有些測試另補了前置條件、等待時機或更嚴格的斷言。第一輪失敗數不能當成刪掉的斷言數。

#### main 的舊 take 測試與兩種模式共用的驗收

| 對照 | 舊斷言、改動與理由 |
| --- | --- |
| 探測 | `onsen-take-daemon` 的舊版要求對舊伺服器只探測一次、觀測不帶 connector、只寫一次舊版警告，404、409、斷線就轉 pull。`onsen-take` 的 400、404、409、offline 也直接回字串 `pull`。現以含 mode、take 與狀態的回應區分暫時無法確認、拒絕與已確認的模式，等待或重試期間禁止未授權的 peek、take 與 ACK，避免雙重領件。舊 pull 的暫停與恢復保留，兩種 409 外層欄位都驗。 |
| 網路 | `net-recover-onsen` 斷線回 `pull`、重連回 `take` 改驗 `.mode` 的 `unavailable` 與 `take`。共用池多個請求並行失敗，驗重置恰一次與 spool 排空，移除日誌必須含 `failures=3` 的時序假設。 |
| 游標 | 舊列表只有 `items/as_of`，peek 要求把伺服器當下時間直接當 `changed_after`。新版驗伺服器給的游標，涵蓋同毫秒跨頁、重讀、遺失與重試。fixture 補上游標與版本，原有控制、DM、群組、hook、mail、重啟及退出結果繼續驗。 |
| 領件 | 舊 mock 用 `taken` 計模型命令與拒絕通知的單次領取，新事件名為 `claimed`。逾時允許重送同一 idempotency key，驗一份有效授權。退回 `not_taken` 後用單次 offer 與結果序列驗證交談改變前沒有再領。 |
| 關閉 | 舊 worker 在 hook 前關閉必須維持原 waiting 版本、零 take、零 report。領取途中關閉則只准一個 HTTP 請求，note 含 worker id。現有授權才能交回 main，競態可用同 key 重試，恰一次 `reassigned`，標明「分身被關掉」，失敗數不增加。 |
| 信件交回 | 舊 queue 關閉會令未變版本的信無 claim、無回報、無 M1 紀錄，待下一次無游標掃描以新 event 和新 lane 接收。現在持久化關閉請求，領件後回交 main，跨離線與重啟仍只路由一次。已領未開工只回報重派，已進 session 的正常退出亦按關閉交回，避免舊 lane 自報完成或把信交錯對話。 |
| 終態 | 舊測試在 idle 到 HTTP ACK 間仍持有已完成件，SIGKILL 後第一則觀測也續租它，connector 固定 `mac-mini/adam`。現以持久化終態停止續租、按狀態目錄取得穩定 connector，重啟先送完回報再領新件。永久拒絕由只找 `missing` 加強為比對被拒順序及 409、404、400 原因。 |
| 409 | 另一 connector 持有時，舊測試要求 `active=false` 和固定日誌全文。現在 take 路由仍有效，`canReceive=false`，45 秒內不領件或 peek，告警一次，待確認後才可寫入，避免切回 pull 搶件。 |
| 卡住 | 舊 M2 假設 `stuck` 後原 session 最後 Stop 一律完成。現驗各 claim 先記 stuck，確認卡住才重啟一次，舊 PID 結束後依事實結案或 cut，同件只計一次失敗。 |
| 用量 | 舊「60 秒後只有人可探測」及 v2「人和信一起等 keeper clear」都與 Joey TG 9392 相衝。人的新訊息立刻交付，被拒記 `usage_limit`。新程式件按節奏探測，已遭拒的程式件等待，clear 後由信件探測。拒絕仍驗 `usage_limit_probe`、reset、重啟及下一封信節奏。 |
| roamer | 舊「永不探測 Items」、`wo197-final` 固定比對 `const CONNECTOR`、單靠 ROAMER 載入及無 token 分支。已選、有路由的 roamer 可切換 connector，無路由時告警等待，保留本機模式和排空。`telegram-bridge` discovery 與 `*` 名單因此納入有 port 的 roamer。 |
| Esc | `lanes-esc-hold` 補 claim 的阻擋、交回和未結案查詢。保留可逆 Esc 到下一 prompt 才 cut。 |
| 對端 | `onsen-reply-ref-daemon` 的 `/healthz` 從空物件補為可辨識的 pull daemon。兩個引用斷言照驗，v2 的九個原案例原樣另放 `onsen-take-reply-ref-daemon`。`lanes-wo175-reply` 等第一件 offered 再送下一件，仍驗 did、BTCC 編號、收件人、持久化，並驗 pull 缺明確引用時不自動選 Call。 |
| 模式 | `onsen-status-wo157` 缺 subagents 目錄時，舊 main 要求 null，舊 v2 要求 0。pull 保留未知值，take 視為 0 以便已停止的 session 結案。`onsen-take` 的 Registry fixture 明確傳入 take 模式。 |
| 編輯 | 舊 main 對已知原件也顯示 `??:??Z`，v2 `onsen-step2` 缺時間用空字串。pull 在 Telegram 與 Onsen 原件 ID 都相符時復原原始時間，其餘用 `??:??Z`。take 保留歷史回查與明確空白 fallback。 |
| 回覆 | `recipient-note` 的舊卡片要求回 Call 必填 BTCC 編號並自動 no-reply。現依持有的 Call、引用與模式判定，新 Call 的卡片說明填 to、because、text。`lanes-c5` 使用另一名 peer 以確實走新 Call 的 hop limit。`lanes-h14` 保留過量告警另驗 silent。 |
| 寄件 | `onsen-inbox` 的 400 原因在 pull 保留簡式失敗，在 take 才附原拒絕。加驗三個不合收件條件的回條後失敗計數由 2 增為 5。`onsen-pull-daemon` 保留原 relay 與 verified，增加 reply_to_id、no_reply。`lanes-wo127` 保留同 lane 恢復並核對決定已 POST。 |

#### v2 相對於後續 main 的舊驗收

| 對照 | 舊斷言、改動與理由 |
| --- | --- |
| 信箱 | `bench-cred.daemon` 原在 `/due` 驗三種測試身分狀態，`lanes-wo128` 查七天內到期。現驗實際的 `/list`，才能涵蓋仍待決的信。WO-128、137、220 的 fixture 提供對應即時信箱，M4 等讀取及 offer 完成。 |
| 啟動 | `fleet-launch` 原本固定 argv 索引、settings 路徑、字串順序、正式啟動只產生兩檔。現納入帳號設定、產生的 hook plugin 與 pin，以實際 mainArgs、尾端 resume、相等或只差排列驗證，dry 仍禁止寫檔。 |
| 交接 | B20、digest 的 ledger_query 只准 since、kind、text，現增加 handoff 查全文。`lanes-pl3-aidc` 加驗關聯摘要標題。A5 的舊 hook 自動把已停止件的 `8801` 填入新 Call，現保留新 Call 原意，信件仍標 no_reply。C3 改在 routing 確認有 Item 才帶 ledger_text，分開驗事件與原文。 |
| 投遞 | `lanes-golive-peer-scope` 的成功字樣、`onsen-pull-daemon` 的 e2、e3、e4、mailbox、main 與日誌原把對端輪詢或收件匣接受當作 delivered。改驗對應目的地 accepted 或 queued，session 收到才算交付。拒絕另標示命中句子。 |
| 關線 | `lanes-handoff` 舊斷言要求後續兩筆全進 ledger、兩筆 fyi、沒有主線工作，且提示已關閉。`lanes-router`、WO-218 舊驗 `thread-gate/already stopped` 或 missing lane。現保留原 stop 和單次交接，新要求按 `closed-thread` 交 main，第一件與後續併批分開驗，silent、no_reply 才靜默留帳，避免丟掉未答工作。 |
| 暫覆 | M3、WO-128、WO-140、X3、wake-decide 的「主線會在」改「由主線接手處理」，避免預告未保證的時間。焦點卡缺漏測項保留。WO-140 指定 mail 仍保留原事件 reply_to，舊版要求空值。 |
| 收據 | `lanes-mail11023`、W-D、WO-129 的成功 fixture 增加真實 Bash exit code 0。`main-hook-turn` 失敗另驗 exit code 2，避免只靠 CLI 輸出文字判定完成。WO-164 改由第三人發問以分開新信與回答。 |
| 續接 | WO-200/204/209 與 `onsen-wake` 人的輸入從 `held:wall` 改驗 `main_now`。區分 rate_limit、模型錯誤與對話結束，續接文字標示真正中斷原因與原件，仍驗選單、重啟、未送達及背景工作數。 |
| 顯示 | `usage-wall` 改驗完整系統警告、立即送入與未讀件重送。`recipient-note`、`wake-decide-router` 依讀者權限呈現可用性，取消對所有人顯示用量原因與解除時間。`screen-status-observation` 未知 queue 多驗 oldest_at、items 皆 null。 |
| 引用 | `onsen-connector` 原要求一般發送結果含 replyToMessageId，改驗領取的結果才帶引用，保留 conversation 與訊息編號。 |
| 觀測 | `onsen-observation` 仍驗第一次與第二次發送，另核對 reported_at。daemon 等拒絕計數更新。動作取消、inbound 未 ACK 的次數與行為保留。`onsen-step3-daemon` 補程序身分，`roamer-sessions` 隔離 HOME、workspace 及 tmux。 |
| 置頂 | `onsen-visible` 與 `telegram-bridge-stage2` 原在刪除或取消置頂時寫停用檔、停止編輯。現刪除後下次變更重建，取消置頂後繼續編輯，24 小時內至多補釘一次，跨重啟記住，明確 dismissed 仍停用。 |

本輪把五輸入對照的基準從 `657b03b` 改為 `a8875aa`。合併帶入 1.59.53 的分段帳本 fixture 和按 gate 等待 lane 結束的測試，原讀取上限與五項探針都保留，再加三項。沒有調寬 B2 時限或排除失敗測項。

---

## 歷史附錄 · Call 17820 · 1.59.52

以下記錄第一輪當時的數字、衝突和待決問題。第二輪的決定及測試結果列在上方。逐案表最後一欄為本輪補註，其餘統計沿用第一輪。

基準為 telegram-http 1.59.52（`657b03b`），take 母版為 `7905b66`。分支起點 `0cfd75d` 包含任務 brief。合併提交 `b32b3f5` 的第二個 parent 就是指定的 take 母版。版本維持 1.59.52。runner 負責推送這個分支，Sonn 後續整合 1.59.53。

## 第一輪跑過的測試

| 程式與驗收來源 | 檔案 | Bun 收集 | 通過 | 失敗 | 略過 | 另報非同步錯誤 | 斷言 | 耗時 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 合併版全庫，Telegram 與 Discord 同次執行 | 305 | 3,089 | 3,075 | 1 | 13 | 0 | 25,990 | 1924.98s |
| 合併版 Discord 目錄全套 | 5 | 37 | 37 | 0 | 0 | 0 | 99 | 1389.00ms |
| 合併程式＋1.59.52 原始 Telegram 驗收 | 291 | 2,665 | 2,569 | 83 | 13 | 34 | 21,663 | 1338.41s |
| 合併程式＋v2 原始 Telegram 驗收 | 279 | 2,817 | 2,690 | 116 | 11 | 2 | 23,140 | 1854.10s |
| 合併程式＋1.59.52 原始 Discord 驗收 | 5 | 37 | 37 | 0 | 0 | 0 | 99 | 1.60s |
| 合併程式＋v2 原始 Discord 驗收 | 5 | 37 | 37 | 0 | 0 | 0 | 99 | 1413.00ms |

各列是獨立執行。Bun 收集數包含略過的案例，非同步錯誤另計。根目錄那一輪的 `other PID` 案例在 5 秒內觀察不到 `main_stream`，單跑合併版連續 8 次都通過，`7905b66` 單跑也通過。`657b03b` 缺少該測項，移入 v2 的原檔會缺 `connectorId` 而無法載入。三版的 Discord 目錄 git tree 相同。以兩個 parent 原封不動的驗收全綠作為發版條件，這個分支仍有未通過的項目。

## 怎麼驗證

Bun 1.4.2，`TMPDIR=/tmp`，`CRAB_LABS_PLUGINS_ENV` 指向空檔。測試使用隔離的 HOME、測試自己的 tmux socket 及本機 HTTP 替身。執行器限制測試對外連線，憑證測項只使用測試自己產生的資料。整個 repo 的單次執行使用 `bun test --no-env-file --preload ./plugins/telegram-http/test-preload.ts`，讓從根目錄啟動時也載入 Telegram 的既有測試設定。個別 plugin 目錄執行 `bun test --no-env-file`。

另用 `git archive` 保留兩個 parent 的原始測試、`test-fixtures` 和 preload，以合併分支的程式分別跑完。每個失敗都用 Bun 的 `-t` 從該檔單獨選出，在合併與兩個 parent 重跑。兩個 parent 的同名測試有時內容不同，故另外把同一份舊驗收放在對側程式重跑。表中的「無同名」指該 parent 的原檔沒有收集到同名測項。「起跑錯誤」指 fixture 所需的模組或 export 在該程式版本不存在。單跑通過的項目仍計入當次全套的失敗數。

### 五種 pull 輸入

從 `plugins/telegram-http` 執行 `bun test --no-env-file ./onsen-pull-comparison.test.ts`。測試依次啟動 `657b03b` 與合併版的真實 Telegram、agent-inbox daemon。`adam` 使用 pull，同份設定另選 `lab-relay` 使用 take。輸入信件、Call、Joey 訊息、`/clear`、`/model sonnet`。兩邊相同的結果包含 3 則實際交到 main 的 MCP 通知與 metadata、2 個送入 pane 的命令、5 個依序返回的 ACK、8 筆交付狀態及兩則控制回覆。檢查保留每筆訊息的順序、送件內容、次數和去重關係。比較排除獨立心跳、輪詢時點及自動產生的時戳和 ID，終端輸入由測試 pane 記錄。每次 61 個斷言，連跑三次均通過，修正持久化交接後也再度通過。

### 領件、B2 與守門檢查

- `onsen-take*.test.ts` 三檔共 393 通過、0 失敗、3,463 個斷言。包含主件先領、搭載件隨後、主件被拒時搭載件保留在原佇列、session 歸屬、重啟及用量牆探測。
- B2 選取 `lanes-open-work-stop.test.ts` 的 `idle ticks deliver each due`，十次各開新 Bun 程序。每次 1 通過、0 失敗、22 個斷言。十次共 220 個斷言，每次耗時 111.21 至 111.33 秒，包含 daemon 崩潰後的去重與重新排程。
- 持久化的 take 回覆即使在暫停時重送也保留事件引文，永久拒絕會歸檔。修正前 `peer-results.test.ts` 在合併版 6 通過、2 失敗，在 `7905b66` 8 通過，`657b03b` 沒有這個檔案。修正後跟 pull 信箱及跨版本對照合跑 32 通過、0 失敗、218 個斷言。
- 用實際 `tools/pre-push` 比對本機提交，408 個標記、0 缺漏。Bun bundle 成功，105 個模組。

## 舊驗收的差異與發版決定

1.59.52 原始 Telegram 驗收的 83 個失敗，在 `657b03b` 原版逐項單跑皆通過。同樣的測試與 fixture 放到 `7905b66` 程式，81 個失敗，另 2 個載入時缺少 `peekOwnMail`。以 v2 自帶的測試單跑，同檔同名的 68 個通過，15 個找不到同名測項。

- 78 個失敗落在舊 `onsen-take*.test.ts`。舊測試供應只有 `items` 與 `as_of` 的列表，並要求外部 connector 引發 409 後 `active === false`。v2 要求可驗證的 `changed_after`，且 409 暫停時 `active === true`、`canReceive === false`。全套記錄的 34 個額外非同步錯誤都來自已逾時的舊 `onsen-take-daemon.test.ts` 等待斷言。
- 其餘 5 個為舊 Esc fixture 缺少 claim 查詢、網路恢復 fixture 使用舊探測回傳、兩個 Call 引用 fixture 用 `{}` 回應 `/healthz`、一個 roamer 測試查找舊版的原始碼字串。真實 1.59.52 daemon 提供身分欄位。合併版以這些欄位判定舊 pull 對端。
- v2 原版 `onsen-take-daemon.test.ts` 172/172 通過，原版 `onsen-take.test.ts` 207/209 通過。兩個單元測試的差異涉及成員模式。原測試建立 `Registry` 時未指定 take，因而拿到 pull 的未知背景數。正式 take daemon 傳入其模式，已停止的 session 可以結案。另一個測項要求人的訊息也等到牆解除，1.59.52 已要求人的訊息即達。合併後程式項目仍依節奏探測，保留 `usage_limit_probe`、重啟及回條期限。
- 編輯訊息時，pull 只在相同 Telegram 訊息與 Onsen 原件 ID 上補回原文時間。無從核對時使用 `??:??Z`。take 保有原來的歷史回查。兩版原始測試對舊 fixture 的缺值有不同期望。

v2 原始 Telegram 驗收的 116 個失敗分布於 42 個檔案，涉及後來的啟動設定、用量、交接、收據、佇列顯示及已更新的 fixture。另報的 2 個非同步斷言在 `lanes-m3-obligations.test.ts` 和 `lanes-y-x3.test.ts`。

### v2 原始失敗的單跑統計

| 單跑組合 | 通過 | 失敗 | 無同名 | 起跑錯誤 | 逾時 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 合併程式＋v2 原始驗收 | 14 | 102 | 0 | 0 | 0 |
| 1.59.52 自帶驗收 | 94 | 5 | 17 | 0 | 0 |
| v2 自帶驗收 | 108 | 8 | 0 | 0 | 0 |
| 1.59.52 程式＋v2 原始驗收 | 15 | 98 | 0 | 3 | 0 |

第一輪當時待 Sonn 與 Chiron 決定 1.59.53 是否以按成員分開的 pull、take 契約作為發版標準。若兩個 parent 的歷史斷言都要逐字通過，需先決定舊 take connector 的辨識方式與 409、游標的版本契約。第一輪另列給 Call 17781 的是 `restoreLines` 與 `savedMainCall` 兩處 `lanes/state.jsonl` 整檔讀取。兩項決定與修正均見第二輪。

## 第一輪跑不了的與原因

合併版有 13 個環境條件略過。2 個需要真實 Claude CLI，1 個需要 macOS 的 launchd 與 lsof，2 個需要 Genesis 時鐘 shim，8 個需要 Chiron 外部的螢幕標註、JCS、紀錄樣本或驗證器。這次使用 Linux 與本機替身。Mac mini 的記憶體修正與實機量測屬 Call 17781 的後續整合。

另行嘗試獨立 TypeScript 檢查時，缺少 Bun、Node 型別宣告，兩個 parent 在相同條件下也有編譯診斷。上表採計實際 Bun 測試與另列的 bundle 結果。

## 15 個衝突檔的取捨

| 檔案 | 合併後行為 |
| --- | --- |
| `channel-bot-control.ts` | 保留 main 在清除前辨識 PID 與 session、取消既有工作的回呼。模型切換沿用 v2 的 pane 綁定，實際成功、失敗和重試都有對應結果。 |
| `model-control.ts` | 初次切換和重試都走 pane 綁定回呼。保留 main 在輸入指令之前取得 PID、session 和是否會鍵入的資訊。 |
| `fleet-mail.ts` | 保留寄件者、自己的信件預覽、待處理卡片及以信回 Call。take 可把會話持有的 Call、引用和結果一起交回。兩邊既有的成功回條都可辨識。 |
| `lanes-digest.ts` | 一般摘要保留 main 的裁切、交接及承諾編號。精確查詢 v2 批次項目的事件編號時可取回全文。 |
| `lanes-main.ts` | 保留人的訊息即時送達、依讀者顯示用量資訊、拒絕模型、open Tasks 與欠答的 Stop。take 先領主件再領搭載件，綁定目前本機 session。領取途中牆被解除時重新檢查人的訊息，新程式項目可探測用量牆，先前被拒的項目等狀態改變。重啟及續接項目保留原會話歸屬。 |
| `lanes.ts` | 保留 WO-227 的交接內容、引用與阻擋原因，以及 watch、work 和 message 的使用路徑。take 的領取、退回、收據、修正及 thread 關閉均檢查持有人。保留已持久化的 peer 回答恢復、take 承諾回呼與 main 的交接檔更新。pull 使用原來的明確引用，take 的回條沿用該件的期限並套用用量文字規則。 |
| `onsen-claims.ts` | 以本機 session 與 turn 辨認持有人和結果，同時保留用信件回覆 Call 的已讀繫結。 |
| `onsen-client.ts` | 保留 item/self 寫入和 mail_read 兩種 spool 資料、回報進度、可重送收據。信送達 session 時即可記已讀。 |
| `onsen-inbox.ts` | 驗證 Onsen 對指定收件者的成功回條，保留 Call ID 和狀態。take 的原事件引用與永久拒絕資料依模式提供。pull 保留 1.59.52 的回傳格式。 |
| `onsen-items.ts` | 同一筆項目可攜帶 main 的 mail_call_reply，以及 v2 的收件目標、搭載件和交接目的地。 |
| `onsen-receive.ts` | 保留信件送達、繫結、已讀與結果回報，並分辨成功授予、已被領取和已不存在的項目。 |
| `onsen-reply-ref-daemon.test.ts` | 原 main 的斷言全部保留。pull 對端的健康回應使用真實 1.59.52 的識別欄位。v2 的案例保存在獨立的 `onsen-take-reply-ref-daemon.test.ts`，各自啟動對應的 daemon。 |
| `onsen-take.test.ts` | 保留 main 的人訊息穿牆案例與 v2 的領取、續接、擁有權和程式探測。新增已被拒程式項目與新項目的區分。 |
| `server.ts` | 保留 main 的健康狀態、children、watch、verdict、work、信件預覽、清除歸屬。take 觀測包含 connector、持有項目及可收狀態。舊 pull 的回條區分入列和實際交付。配對端離線時，只有全新且無待處理資料的 inbox 可用不取件的游標請求確認 pull。legacy mesh 送件沿用原有路徑。 |
| `tools/canaries.txt` | 合併兩邊的守門標記。調整實作變動的文字比對，涵蓋人的到件、續接、牆解除和打斷情境。 |

### 多段衝突的對照

區段依 `91ecd03`、`657b03b`、`7905b66` 做三方文字合併時的檔內順序編號。

| 檔案與區段 | 選擇與可觀察的效果 |
| --- | --- |
| `lanes-main.ts` 1–3 | 保留 main 會帶初始 context 的 session 來源，另用 v2 的 cut-turn 型別。hook 同時接收 Bash exit code 與 v2 的工具欄位。回應可攜 `item_stop`。 |
| `lanes-main.ts` 4–8 | `pump` 接受人的插隊和續接就緒兩種喚醒。人的項目可穿牆。程式按節奏探測，Task 仍需 idle。領件、handback 和本地 resume 各自檢查 session，重啟中暫停送件。 |
| `lanes-main.ts` 9–11 | 先將續接原句存入回條，再提供 main 的有篩選 pull。PostToolUse 保留重啟提示和 hook 來源。Stop 保留 take 的完成檢查、main 按 prompt 的欠答與引用編號。 |
| `lanes-main.ts` 12–14 | 失敗的牆探測啟動 take 重啟，按讀者決定用量文字。SessionStart 保留 main 的來源與 `model_refused`，Task 掃描同時遵守模型拒絕和 take 重啟狀態。 |
| `lanes.ts` 1–5 | 合用 main 的信箱、peer reply 和用量資料，以及 v2 的探測和 Call 型別。事件只初始化一次，同時更新交接檔與 take 承諾。恢復 peer 回答及被拒提醒。事件可帶 queue sender 和帳本全文。 |
| `lanes.ts` 6–11 | 喚醒規則保留 thread 綁定，遇已關閉或未取得項目就跳過。沿用 main 對 mail 回 Call、靜默、去重與交接的規則。僅 take 項目等待 Onsen 領取、回交持久化後才關 thread。異步結果回到原主線或 lane。 |
| `lanes.ts` 12–14 | worker 綁定每筆 item 的 run 和轉送內容，同時在子程序實際啟動時確認信件已讀。保留 main 的 settings 及 v2 的 keeper 探測狀態。 |
| `lanes.ts` 15–18 | 保留 main 的長交接記錄、WO-227 內容與原始引用。take 重派帶回原因、原本的期限及 item 引用，承諾進入原持有人或 main。pull 顯示既有回覆說明及承諾編號。 |
| `lanes.ts` 19–22 | 明確指定的 mail 仍走信箱。pull 用觸發項目或明確引用查回 Call，take 只從該 run 持有的項目找回答。兩種路徑都保留已送達判斷與帳本紀錄，有對應事件才寫其結果。 |
| `lanes.ts` 23–26 | pull 保留 CLI receipt 的 exit code 與重試結果。take 先核對收據的持有人。關 lane 保留 main 的關閉時間與 v2 的持久化請求，inbox 回報同時接受原先的 no-reply、引文與 Call ID。 |
| `server.ts` 1–6 | 保留自己的信件預覽與待辦卡、`message` 工具及 `/clear`、`/model` 的原有歸屬。把 switch 綁定回呼交給 connector 或 roamer。寄件保留發件人、揭露規則、Call ID 與交付狀態，take 可附持有人、引文及結果。 |
| `server.ts` 7–12 | 入件同時支援本機訊息編號、take 引用與帳本全文。傳送使用每個收件者的去重回條，區分入列與送達。保留 topic、roamer 目的地、main 的 crawl hints 和驗證程序。lane 傳送沿用相同 Call 回條。 |
| `server.ts` 13–15 | 保留 main 在本地使用的 health、watch、peek 與 verdict。roamer 使用適合該角色的 registry 和狀態回報，依 `canReceive` 刊登 take connector 的接件狀態。 |
| `server.ts` 16–19 | main 接收一般 page 訊息，roamer 的持有項目回到其目的地。每筆更新傳給 `message`。health 一併呈現 children、獨立模式狀態與 take 的串流計數。 |
| `onsen-client.ts` 1–5 | spool 型別、辨別清單、寫入及重播都保留 `mail_read`、`item`、舊 `self` 和 take 收據。項目交給 session 時寫已讀，排程完成仍處理缺少收據的狀態。 |
| `onsen-reply-ref-daemon.test.ts` 1–6 | 兩套測試各自保留 stub、去重、RPC 與斷言。pull 使用有身分的健康回應，take 原檔逐位元保存於 `onsen-take-reply-ref-daemon.test.ts`。 |
| `channel-bot-control.ts` 1–2、`model-control.ts` 1–2 | 清除前先取得原 PID 與 session，保留可取消的清除回呼。切換與重試把 pane 綁定通知給該命令。失敗時同時解除清除並回報切換結果。 |
| `fleet-mail.ts` 1–2、`lanes-digest.ts` 1 | 保留 main 自寄信預覽、未處理卡片與舊收據格式。擴充 Call 傳送欄位並保留 v2 的 `sendCall`。帳本列仍顯示承諾編號，精確查詢時可傳入未裁切的顯示文字。 |
| `onsen-claims.ts` 1–3、`onsen-items.ts` 1、`onsen-receive.ts` 1 | claim 保留 session、turn 與 context。若 item 是以信回 Call，領取時保存 mail ID，在 `in_session` 回報帶回 `read_mail`。item 型別同時接受 v2 的 target、waiter、搭載件及 main 的 `mail_call_reply`。 |
| `onsen-inbox.ts` 1–2 | 送件結果可攜 main 的 `callId` 與 take 的拒絕資料。只從回應中屬於該收件者且具有有效序號的列擷取欄位。已儲存、已送達、重複各自記錄。 |
| `onsen-take.test.ts` 1–2、`tools/canaries.txt` 1 | 用人的訊息驗證立即送達，用程式項目驗證牆清除後的探測、重啟、再次拒絕與新到件。canary 保留 `own` 和 `resume-ready` 這兩個喚醒來源。 |

## 第一輪列給 Call 17781 的交接範圍

比對 `657b03b`，`lanes.ts` 的 `readJsonl`、`readJsonlFile`、`loadState`、`saveState`、`appendJsonl` 及 `lanes-state.ts` 的 `Journal.write` 函式內容逐位元相同。v2 的功能會呼叫既有 API 記錄新的事件。

| 路徑 | v2 增加的整檔讀取 |
| --- | --- |
| `ledger.jsonl` | 新增的直接讀取在 `onsen-take-daemon.test.ts`，驗證批次紀錄。正式程式的批次摘要新增 `ledger_query(text=事件編號)` 提示，實際查詢會間接使用原本整讀帳本的 `ledgerQueryTool`。 |
| `routing.jsonl` | 新增的直接讀取在 `onsen-take.test.ts`，驗證分流列。 |
| `lanes.jsonl` | 差異中新增整檔讀取為零。以上三個檔案在正式程式新增的直接整讀與 `readJsonl` 呼叫均為零。 |
| `lanes/state.jsonl` | `onsen-resume.ts` 的 `restoreLines` 只在既有收據不足以補回舊續接文字時掃描。另一路在 `lanes.ts` 的 `savedMainCall`，重試時用 `Journal.load(at)` 整讀日誌，按時間重建提交當時的 claim。`Journal.load(through)` 仍需讀整檔才按時間篩選。這兩條路徑交給 Sonn 與記憶體分支一起檢視。 |

## 第一輪全套失敗測項的逐案重跑

### 合併版根目錄測試

同名測項依檔案分組。表中的兩個原版欄使用該 parent 自帶的程式、測試與 fixture。合併單跑欄使用這一節所指的原始驗收。對側欄另把同一份原始驗收放到另一個 parent 上執行。

#### `onsen-take-daemon.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 |
| --- | --- | --- | --- | --- |
| ` a busy main survives a late first notification GET (peer: other PID) ` | 通過 | 無同名 | 通過 | 起跑錯誤 |

### 1.59.52 原始驗收

同名測項依檔案分組。表中的兩個原版欄使用該 parent 自帶的程式、測試與 fixture。合併單跑欄使用這一節所指的原始驗收。對側欄另把同一份原始驗收放到另一個 parent 上執行。

#### `lanes-esc-hold.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `7905b66`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` a reversible Esc retains its Onsen claim until a distinct prompt commits the cut ` | 失敗 | 通過 | 通過 | 失敗 | Esc |

#### `net-recover-onsen.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `7905b66`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` after a DHCP handoff, mention cards, take and the status spool recover on the same Onsen client ` | 失敗 | 通過 | 通過 | 失敗 | 網路 |

#### `onsen-reply-ref-daemon.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `7905b66`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` a lane's reply naming its Call: /send carries refs.call; reply_to an event id gives no reply_to_id, a BTCC number gives both; none named, no refs.call ` | 失敗 | 通過 | 通過 | 起跑錯誤 | 對端 |
| ` the main's send_to_agent with reply_to: the daemon asks the router which Call that names, as the main gave it; refs.call when one, none otherwise ` | 失敗 | 通過 | 通過 | 起跑錯誤 | 對端 |

#### `onsen-take-daemon.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `7905b66`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` daemon probes only once on an old server and keeps observation on the legacy shape ` | 失敗 | 通過 | 無同名 | 失敗 | 探測 |
| ` real daemon routes one unclaimed notification per album at count or 1.5 s and replaces a newer waiting edit ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` a missing sender is logged once and the following Joey DM reaches the journal in order ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` Items without from_kind resolve once per sender and an unknown sender cannot block Joey ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` Joey's DM /stop without from_kind interrupts the session once ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` daemon handles a control at dispatch and immediately completes a re-served done id ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` only the owner’s addressed group /clear reaches the handler, which requires a registered main ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` an Onsen group requires the owner and its bot name, while a direct chat keeps its command handler ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` web command lookup failures log once and the next command runs after recovery ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` an addressed stale /model is refused once without a resend request and only the intended bot handles it ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` an agent in a numeric Onsen chat keeps its member identity and replies to the conversation named by the Item ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` a refused Haiku notice closes its Item on the first claim, before the newer Opus command ` | 失敗 | 通過 | 通過 | 失敗 | 領件 |
| ` a model Item finishes once when both replies encounter 403 at /v1/messages ` | 失敗 | 通過 | 通過 | 失敗 | 領件 |
| ` a model Item finishes once when both replies encounter 503 at /v1/conversations/by-chat/1 ` | 失敗 | 通過 | 通過 | 失敗 | 領件 |
| ` take uses the existing 30 s menu-owner heartbeat and removes only its own file on exit ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` the running worker takes a person at its PostToolUse steer hook ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` the running worker takes a person at its Stop steer hook ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` a worker attributes the Joey wording to his message alone when a guest writes at the same boundary ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` in a group the running worker receives human context at its hook and the other agent on its next run ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` a late lane hook take renders nothing, retries the same key and returns the claim ` | 失敗 | 通過 | 通過 | 失敗 | 領件 |
| ` one hook takes the available messages together, uses the pending edit and drops a cancelled row ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` closing a worker before its hook releases the pending person to M1 without a report ` | 失敗 | 通過 | 無同名 | 失敗 | 關閉 |
| ` a worker closing while its hook take is in flight reassigns only the granted row ` | 失敗 | 通過 | 無同名 | 失敗 | 關閉 |
| ` a running worker receives all the waiting album IDs in one hook take ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` two peek pages of steering reach one boundary in takes of at most 100 IDs ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` a worker that ends before a boundary takes its pending message once at the next run start ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` a daemon restart folds the steer receipt into the interrupted run and reports its cut once ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` a second alert of the running incident is taken and merged at its steer hook ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` a busy lane slot leaves the next alert waiting; its run receives the claim and hands back the note to M1 ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` roamer stays on its local mock bot and never probes items ` | 失敗 | 通過 | 無同名 | 失敗 | roamer |
| ` closing a queued mail lane releases the same waiting version to the next peek without a claim or handoff ` | 失敗 | 通過 | 無同名 | 失敗 | 信件交回 |
| ` closing between take and lane start reports one reassignment with no in_session ` | 失敗 | 通過 | 通過 | 失敗 | 信件交回 |
| ` closing after in_session lets a lane that finishes its work report completed ` | 失敗 | 通過 | 無同名 | 失敗 | 信件交回 |
| ` SIGKILL and restart restores the held id on the first observation and drains the terminal report before peeking ` | 失敗 | 通過 | 無同名 | 失敗 | 終態 |
| ` a real peer hold leaves no M1 or lane reference; release starts a full peek ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` lane exit cap_turns spools cut ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` lane exit cap_usd spools cut ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` lane exit died spools cut ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` lane exit timeout spools cut ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` lane exit budget spools cut ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` lane exit wall:rate_limit spools usage_limit ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` lane exit wall:authentication_failed spools usage_limit ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` lane exit wall:server_error spools error ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` lane exit wall:api_error spools error ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` daemon stays on pull after probe 404 ` | 失敗 | 通過 | 無同名 | 失敗 | 探測 |
| ` daemon stays on pull after probe 409 ` | 失敗 | 通過 | 無同名 | 失敗 | 探測 |
| ` daemon stays on pull after probe network error ` | 失敗 | 通過 | 無同名 | 失敗 | 探測 |
| ` WO-227: a take-mode mail carrying the Onsen call reference is read in the asking worker session ` | 失敗 | 通過 | 無同名 | 失敗 | 游標 |
| ` the mail lane takes its two coalesced events together and completes both ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` take routes a group mention by an agent as a peer and keeps the member on the channel tag ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` take keeps Joey’s DM on the person route when Onsen cannot identify its sender kind ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |

#### `onsen-take.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `7905b66`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` switch, prerequisites, stable machine/member and all probe refusals ` | 失敗 | 通過 | 通過 | 失敗 | 探測 |
| ` peek uses server time, waits without claiming and reads a gated row again on release ` | 失敗 | 通過 | 無同名 | 失敗 | 游標 |
| ` idle main takes before offer, binds, completes only after final Stop and idle with the conversation reply ` | 失敗 | 通過 | 通過 | 失敗 | 終態 |
| ` while busy mail waits, a person binds inside PostToolUse, pre-switch work finishes without an item report ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` an idle mention delivers the three earlier messages and the current one in one notification from one claim ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` during a turn a guest reaches the hook while an agent mention waits for the next idle offer ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` the main attaches the Joey DM wording only to his message in a mixed pull ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` after the wall’s 60 seconds only a person probes, and an interrupted agent message reports cut ` | 失敗 | 通過 | 無同名 | 失敗 | 用量 |
| ` 20 s without a bind returns the offer, the same did can bind once on a new claim ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` a later hook reopens a final Stop; owed and background remain claimed through the next session Stop ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` message ends with UserPromptSubmit  -> cut_person ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` call ends with UserPromptSubmit  -> cut ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` message ends with SessionEnd  -> cut ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` call ends with StopFailure server_error -> error ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` message ends with StopFailure rate_limit -> usage_limit ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` asked restart closes the commander’s work and cuts the peer on the same turn ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` restart renews the same connector, terminal report survives outage and blocks peek/take until ack ` | 失敗 | 通過 | 通過 | 失敗 | 終態 |
| ` not_before, rides_next and parked refusals are checked by id; a vanished row leaves the local queue ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` hook timeout gets nothing; the exact take is replayed and its claim returned through ir ` | 失敗 | 通過 | 通過 | 失敗 | 領件 |
| ` late conflicting report is logged, a permanent 4xx is rejected and the spool advances ` | 失敗 | 通過 | 通過 | 失敗 | 終態 |
| ` a foreign connector pauses all receives for 45 s and keeps the observation latched ` | 失敗 | 通過 | 通過 | 失敗 | 409 |
| ` M2 stuck is intermediate, the lease remains open and the final Stop completes it ` | 失敗 | 通過 | 無同名 | 失敗 | 卡住 |
| ` walled main takes a person's message at once and leaves mail waiting; a refusal reports the reset time; the mail is the keeper-clear probe ` | 失敗 | 通過 | 無同名 | 失敗 | 用量 |
| ` one album offer acquires its three rows in one request and sends one notification ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` both closed-work notices on inherited rows, take=false ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` an inclusive timestamp shared by two pages does not route unchanged gated rows twice ` | 失敗 | 通過 | 通過 | 失敗 | 游標 |
| ` 1.59.40 (Epeius #203032; contract §4): a row handed back (not_taken) is not claimed again until the conversation changes ` | 失敗 | 通過 | 通過 | 失敗 | 領件 |

#### `wo197-final.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `7905b66`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` (b) server.ts loads roamer-telegram.ts once, by a dynamic import behind ROAMER (ROAMER_MODE=1, not the agent-inbox daemon); nothing else names it ` | 失敗 | 通過 | 通過 | 失敗 | roamer |

### v2 原始驗收

同名測項依檔案分組。表中的兩個原版欄使用該 parent 自帶的程式、測試與 fixture。合併單跑欄使用這一節所指的原始驗收。對側欄另把同一份原始驗收放到另一個 parent 上執行。

#### `bench-cred.daemon.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` named, Onsen mail and feed ` | 失敗 | 無同名 | 通過 | 失敗 | 信箱 |
| ` named, BTCC mail and legacy Fleet Core feed ` | 失敗 | 無同名 | 通過 | 失敗 | 信箱 |
| ` unset, Onsen mail and feed ` | 失敗 | 無同名 | 通過 | 失敗 | 信箱 |
| ` unset, BTCC mail and legacy Fleet Core feed ` | 失敗 | 無同名 | 通過 | 失敗 | 信箱 |
| ` named, Onsen mail and legacy feed without a BTCC base ` | 失敗 | 無同名 | 通過 | 失敗 | 信箱 |

#### `fleet-launch.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` command: the launch built from today's manifests > Mac mini supervisor agent: same flags as the live TUI, one --model, lanes args, env from the manifest; AGENT_INBOX_HTTP_PORT is not exported ` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |
| ` command: the launch built from today's manifests > supervisor manifest without .lanes/enabled: lanes-launch still runs (it is in claude_command; the supervisor never gated it) ` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |
| ` command: the launch built from today's manifests > Sonn's channel bot: claude_command's own --model is replaced (one --model), three channels and ports, lanes agent from the last main-settings.json ` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |
| ` command: the launch built from today's manifests > txmonster agent with its copied manifest (/Users/btai paths, enabled:false): workspace and lanes-launch from this machine; the argv is the wrapper's token for token ` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |
| ` command: the launch built from today's manifests > a manifest with structured fields only (the corrected txmonster shape, no claude_command): channels from .channels, the defaults for the rest ` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |
| `` command: the launch built from today's manifests > chiron on a plugin copy: lanes-launch is the copy's (through its `current` symlink, as `bun <path>` resolves it); launch.plugin_dir wins over claude_command `` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |
| ` command: the launch built from today's manifests > --dry writes nothing: no main-settings.json, main-expected untouched, the lanes fresh marker stays; command without --dry writes only the two lanes files ` | 失敗 | 無同名 | 通過 | 失敗 | 啟動 |
| `` session choice > next-args `--resume <id>` → lanes --session <id>; the rest of the file stays; consumed (renamed .used.<ts>) only when start takes it `` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |
| ` session choice > the fresh marker → lanes --fresh (a new id), consumed; the marker is ignored when a next-args file is there ` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |
| ` session choice > an empty next-args file is ignored (taken away, with a warning), not a fresh start; session flags in it are dropped when lanes choose ` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |
| `` start > Linux: waits for /healthz, then a command session given as argv (`bash -lc <line>`); next-args taken; state file written; a quote in next-args cannot break it `` | 失敗 | 通過 | 通過 | 失敗 | 啟動 |

#### `lanes-b20.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` B20: ledger_query is a lane tool with the same filters as the main's ` | 失敗 | 通過 | 通過 | 失敗 | 交接 |

#### `lanes-digest.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` ledger_query tool reads the LIVE ledger at call time (a missing file = empty ledger) and is main-only ` | 失敗 | 通過 | 通過 | 失敗 | 交接 |

#### `lanes-golive-a6.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` A5: the stop mark per line: a mail gets no_reply, a call gets reply_to (the stopped call it answers), a feed post nothing ` | 失敗 | 無同名 | 通過 | 失敗 | 交接 |

#### `lanes-golive-c3.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` C3 server.ts: the lanes /inject branch goes to the router (no hub doorbell since 1.52.0), parked deliveries go back through the router ` | 失敗 | 通過 | 通過 | 失敗 | 交接 |

#### `lanes-golive-peer-scope.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` (a) a main's self-initiated mail naming a key file's path and a port is asked the two questions and goes out; its self-initiated call and feed post too ` | 失敗 | 通過 | 通過 | 失敗 | 投遞 |
| ` (b) WO-140: a main's send_to_agent with reply_to that gives a hostname and port goes out as written (asked the two questions; answers_request still sent); its mailbox_reply too ` | 失敗 | 通過 | 通過 | 失敗 | 投遞 |
| ` (c) WO-140: a lane's reply_agent naming a host and a port goes out on every line (asked the two questions); the mail lane's mailbox_reply too ` | 失敗 | 通過 | 通過 | 失敗 | 投遞 |
| ` (c2) WO-140: a refusal names the rule and says to send again on the same line; the main's call with reply_to that gives a credential is refused, then goes out once ` | 失敗 | 通過 | 通過 | 失敗 | 投遞 |
| ` (d) a credential value is refused on every path, self-initiated included ` | 失敗 | 通過 | 通過 | 失敗 | 投遞 |
| ` (f) WO-140 (1): the router's interim reaches the peer through the agent-inbox daemon (/lanes/send → its /inject) marked no_reply, as a reply to the request ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |

#### `lanes-handoff.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` 002f: a stopped thread stays stopped: the stop wakes the main once, later messages on it are recorded and wake nobody ` | 失敗 | 無同名 | 通過 | 失敗 | 關線 |

#### `lanes-m3-obligations.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` 002j P24 / 002k C4, 002q B09: a peer's request handed to the main: the router tells the peer (its OWN line, its own obligation), the answer becomes the main's with a due time; the lane's own reply still goes out (one); a send on that thread meets the answer, another topic does not ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |
| ` the due sweep: a promised answer past its due time tells Joey once; a hand-over the main has not finished is not pushed while no main is up (WO-201); a main away makes nothing due early ` | 通過 | 通過 | 通過 | 通過 | 保留 |
| ` 002f / 002m G06: a lane that dies three times: its event goes to the main with where each run died (the exit rule) ` | 通過 | 通過 | 通過 | 通過 | 保留 |
| ` 002q G06: a give-up hand-over carries each attempt's record: every call it made with its result, so the main does not query again what an attempt found ` | 通過 | 通過 | 通過 | 通過 | 保留 |
| ` 002k E3 / H4 (model aid kept): a Joey or peer run that declines without looking at the service catalog is held once, with what ./bin/svc prints ` | 通過 | 通過 | 通過 | 通過 | 保留 |
| ` B3: the lane calls nothing and ends before due: the exit rule hands it to the main, the ring stays the router's: one ring at due; the main's report on that hand-over is then silent ` | 通過 | 通過 | 通過 | 通過 | 保留 |
| ` B3: a lane line before due meets the ring obligation: that line rings, the router does not ring at due ` | 通過 | 通過 | 通過 | 通過 | 保留 |
| ` B3: the lane hands the critical alert to the main before due: a ringing report of the main meets the ring (no router ring); with no report by due, the router rings once ` | 通過 | 通過 | 通過 | 通過 | 保留 |

#### `lanes-m4-wake.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` 002m aid (c) 1fb35ef, 002b, A06/C03: lane events that end with their obligations met never wake an idle main; the next Joey message carries them ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |
| ` 002d: a line that rings Joey (a critical alert the lane reported) is information for the main: it does not wake it ` | 通過 | 通過 | 通過 | 通過 | 保留 |
| ` C2: handoff_main while the main is idle is offered at once (one wake); while it is busy it is pulled at the next tool boundary, never pushed; one wake each, never two ` | 通過 | 通過 | 通過 | 通過 | 信箱 |

#### `lanes-mail11023.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` #11023-1, replay of run 6916: handoff_main, then the lane's receipt(run_id, failed, 2 steps not done) records the lane's part and does NOT complete the run; the main's item and Stop check say it owes btcc-receipt complete 6916; its own completion goes through and meets it ` | 失敗 | 通過 | 通過 | 失敗 | 收據 |

#### `lanes-router.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` PL6 P18 (C04, H04): the thread-gate row carries the stopped (owner's) thread, and the peer's own thread separately; P19: the stopped event keeps its real class and owner ` | 失敗 | 通過 | 通過 | 失敗 | 關線 |
| ` PL6: every route row is written by one function: routing.jsonl and lane.route carry the same rows, the follow-up, coalesced, drain, fan-out and digest rows included ` | 失敗 | 失敗 | 失敗 | 失敗 | 保留 |

#### `lanes-w-d.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` 002w D, gap 17, path the main's ./bin/btcc-receipt complete N (PostToolUse): the receipt handed to the main is met and the event closes; until then the turn is asked about it and the event stays open (2a936a7: never met) ` | 失敗 | 失敗 | 失敗 | 失敗 | 收據 |

#### `lanes-wo128.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` WO-128 #1, #8, #9: a can-wait card does not wake the main (no item, no push, no main_wake); the next wake for another reason (Joey) carries 「信箱有 1 件等你決定」 and its line; the decision comes back as in WO-127, Joey gets one line ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |
| ` WO-128 #3, #9: a card with urgent_because wakes the main now (its reason in the item; main_wake urgent_handoff; card_urgency urgent); a blank reason is no reason: it can wait ` | 通過 | 通過 | 通過 | 通過 | 信箱 |
| ` WO-128 #4: three can-wait cards within an hour: the main is woken once (the earliest card's due wake), all three are listed in what it gets; it decides all three ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |
| ` WO-128 #5: after a /clear, a compaction and a restart (and on a resumed main's first prompt) the context the main gets back has the mailbox's count and titles; unreadable: one line that says so ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |
| ` WO-128: the mail lane's card that can wait needs no hand-over (the lane stop does not ask; its line to Joey is the decision run's); one with urgent_because wakes the main by itself (no handoff_main asked; urgent_handoff); handoff_main after either still reaches the main; the 300 s count starts at the wake ` | 通過 | 通過 | 通過 | 通過 | 信箱 |
| ` WO-128 #10: LANES_DEFER_DECISIONS=0 = 1.38: no urgent_because, the old card line, no main rule; every card wakes the main; no mailbox block in the digest or the context; open-handoffs lists the card; mail_due is information; no main_wake row, no card_urgency ` | 通過 | 通過 | 通過 | 通過 | 信箱 |
| ` WO-128 #7: every card decided in these tests was decided before its deadline (0 handled late) ` | 失敗 | 失敗 | 失敗 | 失敗 | 信箱 |

#### `lanes-wo129.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` WO-129 #3: a lane's btcc-receipt complete is refused by the guard with the pointer to the receipt tool (nothing reaches the scheduler); btcc-receipt ack is unaffected; a direct completion call too; the main's own complete is unaffected ` | 失敗 | 通過 | 通過 | 失敗 | 收據 |

#### `lanes-wo137.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` WO-137 甲 #1: an idle main, one card that can wait whose deadline is the next day: no wake at 44:59; one batch wake at 45:00 (the digest lists it, cause batch, told_s 2700); the main takes it, no push after 300 s; no second batch; then the due wake ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |
| ` WO-137 甲 #2: three cards placed within 30 minutes, the main idle: one batch wake 45 minutes after the first, carrying all three; each told by it; no second batch ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |
| ` WO-137 甲 #3: the main woke for something else (Joey) within 45 minutes; the digest riding that wake listed the card: told (via other); 46 minutes after it was placed, no batch wake ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |
| ` WO-137 甲 #4: a batch wake the main does not take (offered and left; or no main at all): nothing is pushed to Joey after 300 s or an hour; one batch, not a second ` | 通過 | 通過 | 通過 | 通過 | 信箱 |
| ` WO-137 甲 #5: a card with urgent_because wakes the main at once (urgent_handoff) and does not start a batch clock; a batch wake still queued whose cards were told meanwhile is not offered ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |
| ` WO-137 甲 #6, replay of atlas 11-24: two board cards placed 14:49:28.584Z and 14:49:30.876Z (deadline 11-25 12:00Z, can wait), the main idle: not at 15:34:28.583Z; one batch wake at 15:34:28.584Z carrying both (1.41.0: none before 11:45Z) ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |
| `` WO-137 甲 #8: LANES_DEFER_MAX_WAIT_S=0 = 1.41.0: no batch wake however long a card waits; the digest has no `cards`; no card_told row; the main's rule is 1.41.0's `` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |
| ` 1.59.37 #9: the batch wake is bound and the turn ends at the account wall (StopFailure rate_limit): its card is not told (card_untold), the batch wake stays owed though the sweep runs, and the next main (after the wall) is offered it again ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |

#### `lanes-wo140.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` WO-140 (3c): an explicit line=mail on a call event is honoured (a mail); a reply to another agent than the caller, or a call without a btcc id, stays a mail ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |
| ` WO-140 (3d): a credential value is still refused (gives_credential >= 0.8) with the new rule text; the corrected resend is checked again and goes out, back on the call line (WO-148: no free pass) ` | 失敗 | 通過 | 通過 | 失敗 | 投遞 |
| ` WO-140 (1): the router's interim to the peer (handoff_main on a peer's request) carries no_reply: true ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |

#### `lanes-wo164.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` Chiron 16:50Z (9): a mail's key is refs.conversation, always: a lane's new mail opens its conversation (the lane owns it); answers carrying it go to that lane ` | 失敗 | 通過 | 通過 | 失敗 | 收據 |

#### `lanes-wo177.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` 六 a lane run's open tool reaches runningLanes() and the observation: doing {kind: tool, tool: Bash} while the call is open, thinking after its result ` | 失敗 | 通過 | 通過 | 失敗 | 保留 |

#### `lanes-wo200.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` WO-200 (b) human probes once at the 60-second boundary ` | 失敗 | 無同名 | 通過 | 失敗 | 用量 |
| ` WO-200 (e) the keeper clear immediately offers an account cut with the interrupted line ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |
| ` WO-204 (a,d) the menu precedes a bare resume, once across repeated refusals and daemon restart ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |
| ` WO-204 (c) both orders of refusal and account cut reach the same clear offer ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |
| ` WO-204 (e,g) a waiting Call takes the clear, a cancelled Call without a local thread closes once and leaves a bare resume ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |
| ` WO-204 a failed stream write leaves the bare resume available on the same clear ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |
| ` WO-204 a person can finish during the wall while an older account cut still waits for the clear ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |
| ` WO-209 (3) plutus: a bare account refusal survives death, a keeper clear while gone, and a journal reload ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |
| ` WO-209 counts a successful stream write even if a refusal and a gen end arrive before it returns ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |
| ` WO-209 counts a successful stream write even if a final Stop and a gen end arrive before it returns ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |

#### `lanes-wo218.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` a peer answer to a closed lane’s call goes to the main ` | 失敗 | 通過 | 通過 | 失敗 | 關線 |
| ` an answer on a stopped thread gets the same quiet decision as thread_owner ` | 失敗 | 無同名 | 通過 | 失敗 | 關線 |

#### `lanes-wo220-batch.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` an idle main gets one main_now hand-over for a due batch, including the card in its turn ` | 失敗 | 通過 | 通過 | 失敗 | 信箱 |

#### `lanes-y-x3.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` 002y X-3, reply first (B09 r1; LANES_REFUSAL_HOLD=0): the lane answered Eve (「重啟由主線處理」) and then handed the request over: Eve is told once when the main answers, the main owes her the answer, the lane's reply stays its own line ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |
| ` 002y X-3 + WO-148: with the hold, the reply that says it was handed over is refused until the hand-over, then goes out (the hand-over-first end state) ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |
| ` 002y X-3, hand-over first (B09 r2, it worked): the same end state as the other order ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |
| ` 002y X-3, the two calls at once: the reply still in flight when the request is handed over: Eve is told once, the main owes the answer ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |

#### `onsen-actions.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` status blockers name their Action (screen-status.ts RecordFacts.actionFor / asked) > a permission prompt: its own Action (actionFor); another menu: the duty officer's question about it (asked); none known, none given, or throwing: null ` | 失敗 | 通過 | 通過 | 失敗 | 保留 |

#### `onsen-connector.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` say: conversation_id from the chat (asked once, cached), reply_to as Onsen's id, no client / chat / delivery; the bridge's numbers back, in order ` | 失敗 | 通過 | 通過 | 失敗 | 引用 |

#### `onsen-idle-agents.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` idle with a quiet screen, a stale positive screen, an unreadable transcript, or no screen reader ` | 失敗 | 通過 | 通過 | 失敗 | 保留 |
| ` the foreground text stays after the keycap in every online state, including a wall over an idle main ` | 失敗 | 通過 | 通過 | 失敗 | 保留 |

#### `onsen-inbox.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` the sender > stored / duplicate / pulling from Onsen's answer; a failure never throws and says why ` | 失敗 | 通過 | 通過 | 起跑錯誤 | 寄件 |

#### `onsen-observation.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` WO-180 the observation sender > a beat with no fresh record (the compute loop stopped, no refresh) sends nothing: the next update sends at once ` | 失敗 | 通過 | 失敗 | 通過 | 觀測 |

#### `onsen-pull-daemon.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` (e) the sender (WO-158): Onsen only; delivered / queued / failed; a mailbox-type recipient keeps its BTCC url; no copy of a pushed mail; no hub polling; ONSEN_SEND off pushes ` | 失敗 | 通過 | 通過 | 失敗 | 投遞 |
| ` (g) WO-164 point 7 (Chiron 15:56Z, his words): the recipient's state Onsen answers with follows the original sentence of send_to_agent (call; mail when its answer carries it); idle adds nothing ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |

#### `onsen-status-wo157.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` Registry.backgroundAgents: background sub-agent transcripts written in the last 10 min (a foreground one by its meta, an old one: not counted) ` | 失敗 | 通過 | 通過 | 失敗 | 模式 |

#### `onsen-step2-daemon.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` an edit of a message the session already has: a new inbound under one line naming the original time; edit_delivered (not replaced) ` | 失敗 | 失敗 | 失敗 | 失敗 | 編輯 |

#### `onsen-step2.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` an edited message reaches the agent > the line in front: the person (Joey for 1828173984), the ORIGINAL time in UTC (date on an earlier day), the Telegram id ` | 失敗 | 通過 | 通過 | 失敗 | 編輯 |

#### `onsen-step3-daemon.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` lanes off: delivered (after the message), in_session when written into the stream, seen and turn_end from the transcript; the status from the registry; /healthz ` | 失敗 | 通過 | 失敗 | 失敗 | 觀測 |

#### `onsen-take.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` a main session with no subagents directory completes at its settled Stop ` | 失敗 | 無同名 | 通過 | 起跑錯誤 | 模式 |
| ` walled main leaves mail and person waiting, keeper-clear probe reports the reset time when refused ` | 失敗 | 無同名 | 通過 | 起跑錯誤 | 用量 |

#### `onsen-visible.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` the pinned status message > deleted: the edit is refused "not found" → off for that chat (a marker file), nothing more; the marker deleted: a new message ` | 失敗 | 無同名 | 通過 | 失敗 | 置頂 |
| ` the pinned status message > unpinned: checked before an edit at most every 60 s (getChat pinned_message not ours) → off ` | 失敗 | 無同名 | 通過 | 失敗 | 置頂 |
| ` the pinned status message > a restart keeps the message (edits it, checks the pin first); "not modified" is no failure; a failed pin is tried again ` | 失敗 | 通過 | 通過 | 失敗 | 置頂 |

#### `onsen-wake.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` part 2: the router (lanes.ts, role tg) with the tap > the target from a stand-in main's hook events: main_now, main_after_step (offered, in a turn), held:wall; a throwing tap changes nothing ` | 失敗 | 通過 | 通過 | 失敗 | 續接 |

#### `recipient-note.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` point 7: a wall — with the time it ends (HH:MM in the lanes' zone), and without one ` | 失敗 | 無同名 | 通過 | 失敗 | 顯示 |
| ` point 8 (WO-177): the lane card's reply_agent line opens with 「先判要不要送」 (Chiron 02:22Z, verbatim); reply attribution belongs to the connector ` | 失敗 | 無同名 | 通過 | 失敗 | 回覆 |

#### `roamer-sessions.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` the roamer's /roam list (WO-183 pin: the same before and after the move) > listRoamableSessions returns exactly this ` | 通過 | 通過 | 通過 | 通過 | 觀測 |
| ` the roamer's /roam list (WO-183 pin: the same before and after the move) > it only listed: claude agents, tmux list-panes and has-session, ps; the dead roamer dropped from the registry ` | 失敗 | 失敗 | 失敗 | 失敗 | 觀測 |

#### `screen-status-observation.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` Chiron's table, field by field > presence / presence_reason / lifecycle ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |
| ` Chiron's table, field by field > activity: running (busy, compacting), paused (a menu or the wall in a turn), stuck, idle (else); busy or stuck with no turn open: the record's own turn (WO-177: online is never unknown) ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |
| ` Chiron's table, field by field > blockers (criterion 10): a permission prompt in a turn: paused, permission, the person it went to on Telegram; /model opened while idle: idle, input_required, model_picker, the duty officer while it watches the pane ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |
| ` Chiron's table, field by field > WO-180 (Chiron 04:42Z, 1, 2): every menu is the duty officer's first while it watches the pane; once it asked, the person asked with that Action; not watched: the person (access.json's, never a fixed name); a permission prompt: the person it went to on Telegram, with its Action ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |
| ` Chiron's table, field by field > WO-180 (Chiron 04:42Z, 3; acceptance 10): /theme then /status: two blockers, a new id and since for each, a record with none between them; one menu across records keeps its id and since ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |
| ` Chiron's table, field by field > turn and trigger (criterion 9) come from the program: Joey's message, a thread, a schedule; last_turn as it ended; the screen's Interrupted marks it interrupted (criterion 12) ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |
| ` Chiron's table, field by field > lanes (criterion 11): one running session per lane run, its trigger its thread (a schedule's: schedule), beside a main waiting on a menu ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |
| ` Chiron's table, field by field > background: the screen's four counts, also with no verdict; nothing read: null (never 0); queue and evidence; no percentage anywhere ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |
| ` Chiron's table, field by field > since: an activity and a blocker keep the moment they began across calls; a change starts again ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |
| ` the program facts behind turn, trigger and last_turn > a turn that goes on after its Stop (another Stop hook held it; chiron 01:23–01:42Z, Chiron WO-169 01:47Z B): never its own last_turn ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |

#### `usage-wall.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` lanes enter note (Sonn #10731) and keeper liveness > lanesEnterNote: what makes the main move again, first; N held → the kept-messages sentence; 0 → without it ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |

#### `wake-decide-router.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` decision 1: the daemon's own notice — the router's interim — leaves with urgency silent; a silent item is recorded only, owner or not ` | 失敗 | 通過 | 通過 | 失敗 | 暫覆 |
| ` decision 2 (13:46Z): the 此刻 line and the same-matter gate read statusOf; the line in Chiron's words for each state (mesh-12112) ` | 失敗 | 通過 | 通過 | 失敗 | 顯示 |

#### `telegram-bridge/telegram-bridge-stage2.test.ts`

| 原始測項 | 合併單跑 | `657b03b` 原版 | `7905b66` 原版 | `657b03b`＋同一份驗收 | 第二輪取捨 |
| --- | --- | --- | --- | --- | --- |
| ` stage two > the person unpins the status message: the next redraw after the pin check stops editing it, writes the off file, logs it ` | 失敗 | 無同名 | 失敗 | 失敗 | 置頂 |
