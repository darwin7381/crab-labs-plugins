# memlab　離線量測 Telegram daemon 開機記憶體

每次執行會在新的沙盒內以 Bun 跑一支完整的 `telegram-http/server.ts`。預設從啟動就取樣，在第 30、60、…、900 秒再取樣，合計 31 點。即使 `Journal.load` 卡住 Bun 的事件迴圈，外部的 Python 取樣器也會繼續跑。

## 在 Air 上準備

- 準備 Python 3.9 以上、Bun、`/usr/bin/sandbox-exec`、`/usr/bin/footprint`。建議先用和目標 daemon 相同的 Bun 版本。腳本會找 PATH 上的 `bun`，再找 `~/.bun/bin/bun`。
- 準備兩個可信的 **plugin 目錄**，各自有 `server.ts`、`package.json`、其他原始碼和已裝好的 `node_modules`。版本需為 1.59.61 或 1.59.62。請用一般檔案形式的相依套件，複製時會跳過符號連結。實驗台不安裝套件、不更新 git。
- 另備一份已去除敏感資料的靜態複本。只給複本路徑，不要指到實際工作區。不要放 `.env`、任何 token、金鑰、憑證、配對資料或真實 MCP 設定。請一併檢查流水帳、spool 及 transcript 文字。實驗台不替內文做去識別化。
- 預留一份資料複本、plugin 及 SQLite 匯入所需的空間。保持電腦喚醒，兩版依序跑。

建議資料目錄如下。兩版比較時都從同一份 1.59.61 的 JSONL 開始。

```text
air-copy/
├── .telegram-state/
│   ├── lanes/state.jsonl
│   └── onsen/                  建議保留 spool.jsonl、spool.1.jsonl、cursor.json 等
├── .lanes/
│   ├── state.json              車道、thread 等狀態，建議保留
│   ├── main-expected           主對話的 session UUID
│   ├── router.json             缺少時用 plugin 的 lanes-router.fleet.json
│   └── …                       ledger、lanes、routing 及其輪替檔等
└── 11111111-2222-4333-8444-555555555555.jsonl
```

最外層只放一份主對話，最好保留原本的 `<session UUID>.jsonl` 檔名。也接受 `transcript.jsonl` 或 `main.jsonl`，這時從 `.lanes/main-expected` 取 UUID，缺少時先用固定的合成 UUID。會把檔案放到沙盒 HOME 裡 Claude Code 對應的 projects 目錄。若 journal 復原的主對話 UUID 不同，會在沙盒內改用該 UUID，並標記 `transcript.rebound`。若只有 journal 而缺了其他狀態，會走較少的開機路徑。

1.59.62 首次讀 JSONL 會起一個 Bun worker 建立 SQLite，結果只會寫入沙盒。取樣不加計 worker 的記憶體。若要量**已完成遷移**的啟動，另備一致的 `.telegram-state/lanes/state.db` 快照，連同配套的 `state.db.migrated`、`archive/` 及必要的 WAL 檔放入，移除該份測試目錄的 `state.jsonl`。1.59.61 只接受 JSONL。兩種狀態並存或兩種都缺時會停止。

## 執行

在此儲存庫根目錄執行。範例中的 `MEMLAB_AGENT` 只決定程序內的名稱，預設為 `memlab`。若車道資料使用特定名稱，可填相同的代號。

```sh
lab=./scripts/memlab/run.sh
data="$HOME/air-copy"
old="$HOME/rel-1.59.61/plugins/telegram-http"
new="$HOME/rel-1.59.62/plugins/telegram-http"
export MEMLAB_AGENT=sandwich-master

"$lab" "$data" "$old"
"$lab" "$data" "$new"
"$lab" "$data" "$old" onsen-thread-handshake
"$lab" "$data" "$old" observation
"$lab" "$data" "$old" system-alert screen-status
```

先比較兩個基準，再對有跳升的版本**每次只關一項**。可一次給多個名字做分組比較。每輪會重新複製，不沿用上一輪的資料或暫存索引。若要先確認環境，可在 Air 上執行以下 24 秒合成測試，結束時只保留終端上的摘要和統計。

```sh
./scripts/memlab/smoke.sh "$old"
./scripts/memlab/smoke.sh "$new"
```

用 `MEMLAB_DURATION_S`、`MEMLAB_INTERVAL_S` 指定正整數秒數。例如 `MEMLAB_DURATION_S=120 MEMLAB_INTERVAL_S=5 "$lab" "$data" "$old"` 可放大開機前兩分鐘。取樣越頻繁，量測本身對執行時間的影響可能越大。

## 關閉開關

表內的兩個行號分別是 `origin/rel-1.59.61` 和 `origin/rel-1.59.62` 的原始碼位置，路徑均相對於 `plugins/telegram-http/`。原版沒有個別開關的地方，只在暫存複本做指定的改動。找不到唯一對應的位置會停止。

| 參數 | 關閉方式與影響 | 程式位置（61 / 62） |
|---|---|---|
| `system-alert` | `SYSTEM_ALERT_FORWARD=0`，停止主對話 watcher 和相關警示 | `server.ts` 3378 / 3394，`system-alert.ts` 69、433 |
| `screen-status` | `JEV_SCREEN=0`，另在複本略過 `new ScreenStatus`，連計時器一起停。其他讀取假 pane 的功能可繼續 | `server.ts` 5345 / 5376，`screen-status.ts` 的 `active`、`tick` |
| `duty-officer` | 沙盒的 `~/.claude/duty-officer/config.json` 設 `enabled: []`，另在複本略過建構及啟動。原版的控制模式也會啟動 picker | `server.ts` 3530 / 3546，`duty-officer.ts` 的 `config`、`start` |
| `startup-picker` | 在複本略過 `startStartupPickerWatchdog`。原版只有共用的控制模式和輪詢時間設定 | `server.ts` 3595 / 3611，`startup-picker.ts` 的同名函式 |
| `observation` | `ONSEN_OBSERVATION=0`，停止 15 秒重算及變更時的 PUT。共用的 status 計算仍會跑 | `server.ts` 5197 / 5228，`onsen-observation.ts` 的 `ObservationPut` |
| `lanes` | `GENESIS_LANES=0`，關閉 journal、車道復原和 handshake，status 改走 transcript | `lanes.ts` 93 / 94，`server.ts` 4841 / 4865 |
| `onsen-thread-handshake` | 在複本的 `setThreadSink` 裝好 sink 後跳過等待 spool 及啟動比對，保留 thread key 與後續同步 | `lanes.ts` 1717 / 1896，`threadHandshake` 1754 / 1933 |
| `wake-decide` | `LANES_WAKE_DECIDE=0`，同時關閉 thread keys、sink、handshake 並改走舊路由 | `lanes.ts` 1373 / 1552，`server.ts` 5022 / 5051 |
| `onsen-record` | `ONSEN_RECORD=0`，停止記錄、同步、handshake、step 3 status、screen-status 及 observation。仍是 connector | `onsen-client.ts` 2561 / 2584，`server.ts` 5156 / 5186 |
| `control` | 不設 `CHANNEL_BOT_TMUX_SESSION`，一併關閉 screen-status、duty-officer、startup-picker 和登入監看 | `channel-bot-control.ts` 的 `isControlEnabled`，`server.ts` 3514 / 3530 |

## 看結果

每輪各有一個私有目錄，預設在 `scripts/memlab/memlab-results/`，也可設 `MEMLAB_OUT` 指定父目錄。請把輸出留在本機。

- `timeline.tsv` 在執行中逐次寫入 `sample`，結束時依 UTC 合併 `log` 和 `mark`。第一欄為啟動後秒數。Mac 的 `total` 和三個分類來自 `/usr/bin/footprint -p <本次 Bun PID>`，Linux 只填 `RSS`。單位均為 MiB，空欄表示未取得。Mac 另存 `footprint-NNN.txt` 供核對。解析器優先採用明列的 footprint，否則用 TOTAL 列，分類取第一個大小欄（Dirty）。
- `daemon.log` 保留 daemon 本身帶時戳的開機步驟、復原數、心跳和關機記錄。其他可能含對話的自由文字會省略。無待復原車道時，原版不會印 `lane run(s) restored`，仍能看 `restore.begin/end`。
- `summary.txt` 列出每個指標的首值、峰值、尾值、最大正增量和時間區間。先從 `IOAccelerator` 跳最多的區間對照 `timeline.tsv`。同一區間若涵蓋多個步驟，可縮短間隔並逐項關閉重跑。程式提前結束、啟動步驟缺失、關閉的功能仍執行，或量測失敗時會標 `INCOMPLETE` 並回傳非零。
- `mimalloc.log` 和終端會印出結束統計。設有 `MIMALLOC_SHOW_STATS=1`，也在 exit 呼叫可用的 `Bun.unsafe.mimallocDump()`。各階段的 `mi_commit`、`mi_peak_commit` 取自 `bun:jsc.memoryUsage()`。allocator 的 commit、Linux RSS 和 macOS footprint 是不同指標，請分開比較。

原版的 system-alert 每 20 秒檢查一次，首次看到大於等於 256 KiB 的檔案會從檔尾開始。對照 `transcript` 的 offset 可確認有找到主對話。`background.begin/end` 和 `watch.history.begin/end` 分別標示背景代理及 watch history 首次讀取的區間。這兩段可能早於警示監看，也可能在關閉 observation 後照常執行。

預設 `JEV_SCREEN=*` 搭配 `SCREEN_JUDGE=program`，所以原版可能印出 `screen-status: off ... no screen judge`。請用 `screen.sample` 確認假 pane 的實際讀取。短於 watcher 週期或復原所需時間的測試無法佐證那些步驟。

## 離線範圍

- `run.sh` 清除繼承的環境。`stage.py` 的 `DATA` 是資料檔白名單，選到符號連結或特殊檔會停止。會另建 HOME、workspace、假的存取清單及獨立 MCP 設定。Bun 帶 `--no-env-file --no-install`。PATH 只放假 tmux 和假 claude，沒有 git。原始碼、資料和相依套件都在 `mktemp -d /tmp/rel-XXXX` 下執行，結束用 `rm -r` 清除。
- macOS 以 `sandbox-exec` 阻擋對外連線、讀寫其他使用者資料及執行其他工具。Linux 需支援使用者命名空間的 `/usr/bin/bwrap` 和 pidfd，在獨立網路、PID 和檔案系統內執行。無法建立隔離就停止。PID 由這次啟動取得，並核對 Bun preload。中止時只對本輪的程序或獨立程序群組送訊號。
- 預設為 Telegram connector，保持 lanes 和 Onsen 記錄開啟，`ONSEN_TAKE=0`，沒有真實領件交接。Onsen、BTCC、Fleet Core、Telegram 和 TypeSafe 都設為 `http://127.0.0.1:1`。複本內的 undici transport 和全域 fetch 使用程序內回應，Onsen 以固定佔位字串通過有無授權的判斷，thread 清單為空，批次僅回 ACK。MCP 在隨機 loopback 埠啟動，拒絕所有外部請求。
- 複本不查舊 PID、不清理別人的車道程序。已登記的主對話在模擬中視為仍存活。車道照常復原和排程，模型 CLI 只回固定結果，可能出現缺少 lane tools 的重試。沒有真實 TUI、外部消息、遠端 thread 內容或模型回覆。若基準沒有重現 2 GB，這些差異和輸入檔完整度都需列入判讀。

解析與複製測試可在本機執行 `python3 -B scripts/memlab/test_memlab.py`。測試只使用合成資料。
