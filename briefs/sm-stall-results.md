# telegram-http 1.59.60 主執行緒停頓回放

## 可重現的放大因素

每兩秒執行的 `server.ts` → `feed` → `updateWatchVerdict` 會讀取子工作，並為 observation 內每個執行中的分身找逐字稿。路徑如下。

- `children-view.ts` 的 `ChildrenReader.read()` 每兩秒重新組合一次。快取命中時略過這一步。
- `watch-work.ts:124` 的 `WatchWork.sessions()` 每個分身再呼叫一次 `transcriptFor()`。舊版每次都重新列出所有車道，未共用前一步的結果。
- 每次列舉都進入 `children-daemon.ts` → `Journal.childRuns()` → `CompletedRows.lastRun()`。舊查詢已用 `last_run` 索引，但每次都要回表讀 JSON，再解析整筆。查詢形狀符合 sample 中的 `sqlite3VdbeFinishMoveto → sqlite3BtreeTableMoveto → getPageNormal → pread`。堆疊沒有 JS 符號，無法唯一定位原事故。

本次用最近七天有完成紀錄的 2,595 條車道估算預設封存後的可見集合。四槽全滿時，一次重新組合加四次逐字稿查找，共執行 12,975 次下列 SQL。2 秒內命中組合快取仍有 10,380 次。若整次超過 2 秒，feed 末尾第二次 read 也可能再度失效。腳本實際次數以輸出為準。

```sql
SELECT body FROM finished WHERE lane=? AND run_ts IS NOT NULL
ORDER BY run_ts DESC, n DESC LIMIT 1;
```

修後執行中車道直接按 ID 查找，仍須通過原有的 main、fork 歸屬與實體路徑檢查。重組時只為 30 分鐘內結束的車道讀取完整記錄。較舊的車道仍能對應 job 和逐字稿。第一次查每條可見車道的 `run_ts,run_id` 使用涵蓋索引，之後重用，移動車道或重開 run 時使相關快取失效。可見清單本身仍須列舉。

## 其他同步查詢

下表列舊版每次操作的主要查詢。一般查詢的共用外層為 `SELECT id,body FROM finished WHERE rec=? … ORDER BY n`。數字為端到端函式時間，含 JS 解碼和呈現。巢狀函式不可重複相加。

| 入口與頻率 | 舊 SQL 條件或操作 | 修正 |
|---|---|---|
| 主線送同行訊息，沒有指定對話線或引用未命中時，`peerThread → peerObs` 一次 | 只有 `rec='event'`，另有最多 128 筆已完成事件供交接備援 | 以開放承諾或收件人及引文查反向索引，保留備援 |
| 附主題的一般通知，非 Joey 本人事件，`createEvents.request → lastOnMatter` 一次 | 只有 `rec='event'` | 以 subject、met_at、n 取最後一筆，與進行中事件合併 |
| 每次 `digestInfo → unseenEvents` 一次 | `NOT EXISTS (SELECT 1 FROM shown s WHERE s.event=finished.id AND s.version>=finished.version)`，候選項再查 `max(version)` | 維護未讀與可見的部分索引，重疊摘要、撤回、暫時投遞與主線修改仍可逆 |
| 每次 `activityList` 一次 | `ms>=?` 用 `by_rec(rec,n,ms)` 只能依 rec 定位 | 改用 `by_time(rec,ms)` 選出 n，依建立順序取回，重用時區格式器 |
| 每次開啟或請求排程回執，`receiptMet` 原本一到兩次 | `n IN (SELECT n FROM tagged WHERE tag='receipts')` | 依 run ID 定位，重複開啟只查一次 |
| 每次 offer 或 bind 的 `cardsTold`，以及 pull 模式每秒一次的 `dueTick → batchTick` | 同一 tagged 子查詢，分別找 cards、waits | 啟動時收集舊卡片，之後只追蹤變動的摘要與未結等待，依卡號查批次 |
| 每次 `WatchWork` 更新承諾清單時，`LaneHistory.openPromises` 一次 | `id IN (SELECT max(id) FROM ledger WHERE promise IS NOT NULL GROUP BY promise) AND kind='commitment'` | journal-index.v2.sqlite 一次性回填 open_promise，後續在同一交易增量維護，刪除分段也會重算受影響的承諾 |
| 單次警報 `routeEvent → appendJsonl → LaneHistory.sync` | `SELECT * FROM src WHERE journal=? AND ident=?`、增量新增路由與更新游標 | 保留增量索引。首次建立檔案、WAL、排程等待仍會影響牆鐘時間 |
| 一次 spawn 或 exit 寫入，`runRec → Journal.write → LanesTap.journal` | 查該 ID，結束時更新一筆 finished、標記與參照 | 沒有全歷史讀取，turn_end 在 exit 內同步觸發一次 |

## 重現

在專案根目錄執行。只需安裝好的 Bun 和外掛依賴。兩版依序執行，原始 JSONL 僅複製，合成寫入和建索引都在各自的私有暫存目錄。結束後自動移除。

```sh
cd plugins/telegram-http
python3 -u - <<'PY'
import tempfile, subprocess, shutil
from pathlib import Path
bun = Path.home()/'.bun/bin/bun'
snapshot = Path.home()/'codex-dev/sm-stall-data/state.jsonl'
bench = 'test-fixtures/stall-replay.ts'
with tempfile.TemporaryDirectory(dir='.', prefix='.stall-before-') as base:
    files = subprocess.check_output(['git','archive','6536188','--','*.ts','test-fixtures/lab-router.json'])
    subprocess.run(['tar','-xf','-','-C',base], input=files, check=True)
    shutil.copy(bench, Path(base)/bench)
    for rev in (base, '.'):
        print('baseline' if rev == base else 'patched')
        subprocess.run([bun,'--no-env-file',Path(rev)/bench,snapshot],env={'PATH':'/usr/bin:/bin'},check=True)
PY
```

腳本依序印出牆鐘毫秒、程序 CPU 毫秒、run 查詢次數、完整讀出的 completed 筆數（scan 和 lastRun，不含單筆 get、記憶體內的 active 和輕量標頭）。查詢參數、工作紀錄與訊息內容都不輸出。

## 同機依序量測

Bun 1.3.11。基準為 6536188，修正含 50ca475。兩版用同一支腳本與相同的 548,140 行輸入。下列時間單位為 ms，除 observation 和 bind 外各跑一次。「讀取」只計上述完整列，時間含等待。兩版依序跑，主機負載和作業系統檔案快取無法固定。

| 操作 | 修前牆鐘 | 修後牆鐘 | 修前 CPU | 修後 CPU | 讀取前 → 後 |
|---|---:|---:|---:|---:|---:|
| Journal.load(true) | 86842.50 | 113787.53 | 11221.62 | 14526.51 | 啟動 fold |
| ChildrenReader.read 首次 | 5148.52 | 265.50 | 135.41 | 48.64 | 2595 → 14 |
| 單一執行中分身 transcriptFor | 600.96 | 0.31 | 65.00 | 0.31 | 2595 → 0 |
| 四槽 observation 第一次 | 3053.72 | 132.99 | 398.67 | 27.06 | 12975 → 14 |
| 第二次 | 1668.79 | 59.78 | 401.48 | 18.76 | 12975 → 14 |
| 第三次 | 2178.87 | 80.81 | 404.32 | 21.21 | 12975 → 14 |
| lanesHealth | 4.31 | 5.13 | 1.32 | 1.23 | 0 → 0 |
| batchTick | 23.79 | 2.85 | 8.98 | 1.56 | 262 → 1 |
| digestInfo | 274.96 | 2.58 | 103.84 | 2.35 | 2707 → 19 |
| activityList 24h | 582.77 | 169.27 | 219.16 | 51.89 | 1112 → 1112 |
| activityList 空窗 | 35.51 | 2.16 | 4.33 | 1.32 | 1 → 1 |
| memoryFacts | 1.32 | 0.31 | 0.86 | 0.64 | 1 → 1 |
| peerThread | 3647.37 | 18.52 | 303.34 | 6.29 | 20424 → 128 |
| receiptMet | 8.18 | 0.51 | 7.79 | 0.97 | 589 → 0 |
| Journal.peerTurn | 13.99 | 66.50 | 8.42 | 14.14 | peer_change |
| routeEvent 警報入列 | 373.09 | 232.30 | 68.67 | 49.65 | 0 → 0 |
| 其中 LaneHistory.sync 各一次 | 161.12 | 14.81 | — | — | src、route |
| spawn 寫入及 tap | 0.32 | 1.77 | 0.32 | 0.41 | 0 → 0 |
| exit 寫入及 turn_end | 5.20 | 2.01 | 1.04 | 0.63 | 0 → 0 |
| request 含主題去重 | 510.78 | 1.15 | 221.30 | 1.15 | 20296 → 0 |
| SessionStart | 19.45 | 5.37 | 5.52 | 5.90 | 92 → 0 |
| bind 含 cardsTold 第一次 | 170.68 | 5.38 | 31.90 | 2.19 | 1673 → 1 |
| 第二次 | 25.35 | 2.43 | 24.60 | 1.16 | 1673 → 1 |
| openPromises 合成一萬筆已結案 | 15.75 | 0.42 | 3.87 | 0.43 | ledger |

## 判讀與限制

- 修前 observation 三次中兩次超出 2 秒週期，修後三次皆在週期內。預熱後每次查 14 筆近期 run，第一次仍需查 2,595 個輕量標頭。車道名單、活躍工作和指定查詢結果仍有各自的成本。空窗測試確認時間篩選不需要全掃；24 小時清單仍須產出所有符合條件的項目。
- 這次負載下，修後首次讀取、一次 observation、路由、24 小時清單與啟動超過 100 ms。路由沒有讀取已完成歷史的批次查詢。單次量測無法拆解其餘的檔案、首次 JIT 和系統等待。peerTurn 查 peer_change 的欄位走主鍵，註冊與舊綁定有部分索引。舊時點重試為保留時鐘倒退語意，仍可能反向尋找符合的歷史記錄。
- scratch 資料庫從 174,014,464 增至 181,354,496 bytes。開機 fold 有額外索引成本，CPU 增加約 3.3 秒。JSONL 格式不變。journal-index.v2.sqlite 修改是可重建的附加表、觸發器及索引，沒有改寫既有 ledger。
- 未提供實際車道表、ledger、逐字稿或現場快取狀態。使用空的隔離環境先初始化，再載入私有複本，避免重播真實 PID、路徑、開機派工及傳送。以合成資料執行四槽讀取、警報入列、分身日誌寫入與 turn_end，未啟動模型或連線。bind 的新版本時間不含正式啟動時收集歷史卡片的成本，另由 5,100 筆卡片的開機測試覆蓋。
- 無法從這四份 sample 證明唯一的 JS 呼叫，亦未重現單次 20–40 秒的線上停頓。計時與工作量可驗證這些同步路徑有問題，尚未驗證部署後的心跳和 Onsen 送達率。

## 相關測試

在 `plugins/telegram-http` 依序執行下列測試。合併重跑、扣除重疊後，共 129 項通過、13 項略過，無未解失敗。未跑全套。

```sh
export TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null
~/.bun/bin/bun test --timeout 30000 lanes-completed.test.ts lanes-digest.test.ts lanes-digest-m3.test.ts lanes-d1.test.ts lanes-d4.test.ts lanes-w-i.test.ts children-view.test.ts -t '^(?!/healthz)'
~/.bun/bin/bun test lanes-history.test.ts lanes-index.test.ts watch-work.test.ts
~/.bun/bin/bun test --timeout 30000 lanes-wo137.test.ts lanes-wo137-receipts.test.ts
~/.bun/bin/bun test lanes-completed.test.ts lanes-m3-obligations.test.ts -t 'notifications, receipts|002q B08|scheduler receipt:|one completion per scheduler'
```

- 第一組共 68 項。略去會啟動 daemon 的 `/healthz` 案例。四槽測試原本用字串比較 macOS 的 `/tmp` 與 `/private/tmp`，改成比較實體路徑後通過。RSS 與 JS heap 上限測試兩次超過 60 秒，未放寬門檻，單獨重跑 44.66 秒通過。
- 第二組 34 項通過。三項索引復原測試第一次呼叫 `lsof` 超過 2 秒，單獨重跑皆通過。缺少 1.59.53 至 1.59.57 的舊版工作樹，13 項相容性測試略過。
- 第三組 22 項通過。第四組 6 項通過，其中 1 項與第一組重疊。
- 新增測試以實際讀取筆數、查詢計畫與結果驗證工作量。覆蓋四槽、2,500 條可見車道、2,000 筆舊 run、2,000 筆同主題通知、1,500 筆已讀和 1,500 筆隱藏事件、1,200 筆同對話線事件、5,100 批卡片，以及 3,000 筆已結案承諾。另驗證重開、撤回、索引升級與分段替換。
- 卡片測試限制的是重複解碼歷史正文的筆數。正式啟動時仍會收集舊摘要，第一次 offer 或 bind 會在記憶體內整理這些卡號與時間，才能沿用該次送達的原因。後續只處理有變動的摘要。超過 5,000 筆已計入的摘要時改為每次淘汰最舊一筆識別碼，避免整批清空後反覆讀回。
