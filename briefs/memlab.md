# 任務：做一個在 Mac（MacBook Air）上重現「常駐程式重開後幾分鐘就 2 GB」的實驗台

## 一手證據
三明治大師的 tg 常駐程式（1.59.61，pid 9122，12-21 03:51Z 重開）：

| 時間點 | footprint |
|---|---|
| 重開後 9 分鐘 | 2.19 GB |
| 2 小時 41 分 | 2.56 GB |
| 6 小時 26 分 | **2,710 MB** |

6 小時 26 分那一次的分類：

| 分類 | 大小 |
|---|---|
| **IOAccelerator 1,904 MB**（Bun 的 mimalloc） | 1,904 MB |
| WebKit Malloc（JSC heap） | 669 MB |
| Malloc Small | 57 MB |

其他事實：
- RSS 只有 86 MB，大部分被壓縮或換出
- 生產 log：03:51:04 開機，03:52:11 才印「lanes: 7 lane run(s) restored from the journal」，中間 67 秒
- 開機時有這些：system-alert 開始看主對話 transcript、Onsen thread handshake、screen-status、duty-officer、startup-picker、observation 每 15 秒
- 我在 Air 上只跑 1.59.61 的 `Journal.load` 重放大師 306 MB 的 `state.jsonl` 複本：4.6 秒，RSS 峰值 254 MB，footprint 79 MB。**所以光是重放流水帳不是 2 GB 的來源**
- 其他 agent 的常駐程式只有 0.15–0.35 GB；Nestor 約 0.8 GB（流水帳 249 MB，transcript 135 MB）
- **重點**：mimalloc 拿了頁面不還，所以只要某段一次配很多，就會一直停在那個高度

## 要做的
在 txmonster 的新分支 `memlab`（從 `origin/rel-1.59.62`）寫 `scripts/memlab/`。它在 **Mac** 上跑一支完整的常駐程式，量它開機後的記憶體：
1. 輸入：一份 agent 資料的複本。我會把大師的 `.telegram-state`（不含 `.env`、token、憑證）、`.lanes`、主對話 transcript 放到 Air 的一個目錄。另外輸入要跑的 plugin 目錄（舊版 1.59.61、新版 1.59.62）
2. 在沙盒 HOME 裡啟動 `server.ts`，讓它**完全離線、不送任何東西**：
   - Onsen、BTCC、Telegram 都指向本機不存在的位址或假伺服器
   - 不碰 tmux 的真 server
   - MCP 埠隨機
   - 車道照常開
   - 盡量走跟正式機一樣的開機路徑，包括 connector mode 和 lanes
3. 每 30 秒用 `/usr/bin/footprint -p <pid>` 記下總數，以及 IOAccelerator、WebKit Malloc、Malloc Small，跑 15 分鐘
   - 同時記 daemon 自己的 log，標出每段開機步驟的時間點，對照記憶體在哪一段跳
   - **只對實驗台自己起的程序量，不碰任何正式程序**
4. 二分用的開關：用現有的環境變數（system-alert、screen-status、duty-officer、startup-picker、observation、lanes、onsen thread handshake…）一次關一個，找出是哪一段造成 mimalloc 暴增
   - 開關清單和每個開關對應的程式位置寫在 README
5. 用 Bun 的 `MIMALLOC_SHOW_STATS=1`（或同等方法）在結束時印 mimalloc 統計
6. 寫成一支 `run.sh <資料目錄> <plugin 目錄> [關掉的開關…]`，輸出一個 TSV 和摘要。在 Linux 上先用小的合成資料把流程跑通（Linux 沒有 footprint，用 RSS 代替）

## 規矩
- 只在工作站做；不碰正式機、Mac mini、agent 資料夾；不送任何東西；不讀不印憑證
- 暫存一律 `mktemp -d /tmp/rel-XXXX`，用完 `rm -r`；自己起的程序全部收掉
- 工作站上另有兩個 Codex（`parity-review3`、`fix-fixture-reap`），不要動它們

## 回報（最後一則，繁體中文）
- 怎麼跑
- 開關清單
- Linux 上跑通的結果
- 我在 Air 上要怎麼準備資料
