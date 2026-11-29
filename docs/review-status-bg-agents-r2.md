# 置頂燈號背景子 agent 複審

**建議暫緩出版 `8938d45`。** 上一輪的雙隻合併交回、同隻數換名、查詢失敗後多編輯置頂，這三項都已修好。仍有一條路徑會讓 Joey 看到錯的零隻。主對話已用 `SendMessage` 喚回 A，子檔稍後才補上身分對應，實際 connector 就把 A 從置頂移除。保持主 transcript 不動，只重啟 connector，A 又出現了。

本次在 txmonster 複審 `origin/chiron/status-bg-agents` 的 `8938d45`。修訂範圍為 `2aaa7e8..8938d45`，共 8 個 commit。逐檔比較沿用上一輪的基準 `1310d50`。伺服器 `fleet-core` 0.42.5 的 `92ea8ef` 已由負責人驗過 0、1、2 隻與置頂文字。

## 阻擋出版的錯數

### P1　身分對應晚到，舊交回蓋掉後來成功的喚回

| 同一 SID 的事件順序 | 持續運行的 connector |
|---|---|
| 主對話用工具 `launch-A` 派工，`async_launched` 結果尚無 child ID | 顯示 1 隻「核對報表」 |
| 主對話收到 `child-A` 的完成通知，只有 task ID，當時沒有對應檔 | 仍顯示 1 隻 |
| `SendMessage` 成功，結果明列 `resumedAgentId=child-A` | 顯示 1 隻 |
| `agent-child-A.meta.json` 補上 `toolUseId=launch-A`，之後沒有新交回 | **變成 0 隻，應為 1 隻** |
| 保留全部檔案，只重啟 connector | 恢復 1 隻，名稱為「核對報表」 |
| 現在才送第二輪的完成通知 | 回到 0 隻 |

同一組輸入用 `BackgroundAgents.read` 連查三次，原 reader 每次都回 0，新建 reader 每次都回 1。另用真實 MCP connector，把喚回、對應檔補齊、重啟、再次交回這四筆 `/healthz` observation 原樣交給 bridge。置頂依序為 **1、0、1、0**。對應檔補齊時，本機 Bot API 把 message 5001 改為「🟢 閒置（13:37 起）」。只重啟 connector，又編輯同一則為「🟢1️⃣ 閒置（13:37 起）· 子 agent：核對報表（最後動作 13:35）」。這兩次編輯之間沒有派工或交回，獨立明細 GET 共 0 次。

reader 遇到尚未對應的交回會保存 task ID。它處理成功的 `SendMessage` 時找不到對象，仍把工具結果記為已處理。稍後綁定 ID 時只補套舊的交回，遺失了兩個事件的先後順序。驗收點是對應檔到齊後，持續運行與重啟得到的 observation 均為 1，下一次真正交回後才變成 0。 [喚回結果](../plugins/telegram-http/background-agent-history.ts#L159) · [補綁 ID](../plugins/telegram-http/background-agent-history.ts#L101)

<details>
<summary>從候選版 repo 根目錄重現 0 與 1</summary>

```bash
bun - <<'TS'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BackgroundAgents } from './plugins/telegram-http/background-agents.ts'

const dir = mkdtempSync(join(process.cwd(), '.agent-review-'))
const reader = new BackgroundAgents()
const add = row => appendFileSync(join(dir, 'main.jsonl'), JSON.stringify(row) + '\n')
const use = (id, name, input) => add({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
const result = (id, data) => add({ type: 'user', toolUseResult: data, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
try {
  use('launch-A', 'Agent', { description: '核對報表', run_in_background: true })
  result('launch-A', { status: 'async_launched' })
  add({ type: 'user', origin: { kind: 'task-notification' }, message: {
    content: '<task-notification><task-id>child-A</task-id><status>completed</status></task-notification>'
  } })
  use('wake', 'SendMessage', { to: 'child-A', message: '繼續' })
  result('wake', { success: true, resumedAgentId: 'child-A' })
  reader.read(dir, 'main')
  const sub = join(dir, 'main', 'subagents')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'agent-child-A.meta.json'), JSON.stringify({ toolUseId: 'launch-A' }))
  console.log(reader.read(dir, 'main').agents, new BackgroundAgents().read(dir, 'main').agents)
} finally { rmSync(dir, { recursive: true, force: true }) }
TS
```

本機逐字輸出為 `0 1`，按喚回規則兩個讀值都應為 1。

</details>

### 其他已重現的錯數

| 條件 | 預期與實際結果 |
|---|---|
| **P1　同一份舊通知在喚回後重播。** A 已交回，隨後 `SendMessage` 成功。重播原 `queued_command`，外層 transcript UUID 不同，`delivery_id`、`source_uuid` 和內容均相同，省略選填的 `runId`。 | 派出、交回、喚回、重播、真正再次交回，應為 **1、0、1、1、0**，實得 **1、0、1、0、0**。只替原通知與重播補上同一 `runId`，五步就全對。程式只用 task ID 與 run ID 辨認已交付的一輪。 [通知來源](../plugins/telegram-http/background-agent-history.ts#L73) · [交回去重](../plugins/telegram-http/background-agent-history.ts#L169) |
| **P2　工作名稱中的 `"failed"` 被當成結束。** 在未收到完成通知的工作上，送入無 status 的系統通知，其 summary 為 `Agent "核對 "failed" 的測試" was resumed by the user`。 | 應維持 **1**，持續讀與從頭讀都變成 **0**。工作名換成「核對 failed 的測試」則都維持 1。已從本機 Claude Code 2.1.322 的通知產生器核對這種 resume summary 與引號處理，再用合成行重播。這裡只驗證非終止通知能否誤扣既有工作。 [舊格式終止判斷](../plugins/telegram-http/background-agent-history.ts#L28) |
| **P2　同 inode 改寫，舊游標前的 128 bytes 相同。** 派出 A，先讀取 `running` 通知與一列普通長訊息。原地把通知改為等長的 `stopped`，保留長訊息，再追加一列。主檔由 851 增至 900 bytes。 | 同一檔持續讀為 **1**，從頭讀為 **0**。反向把 `stopped` 改成 `running`，持續讀為 **0**，從頭讀為 **1**。重複輪詢兩種錯數都保持。上一輪「單獨補換行」的反例已修好，這個條件涉及更早的紀錄被改寫。正常換 SID 另測通過。 [檔案替換判斷](../plugins/telegram-http/background-agents.ts#L81) |
| **P2　只剩畫面可讀時，置頂丟失 10 隻以上的總數。** 缺少主檔，畫面依序回報 9、10、11、12、10、9 隻，無名稱與時間。每筆相隔 6 秒，主狀態與起始時間固定。 | observation 的六個隻數全對，五次變更的 `changeKey` 都不同。中間四筆置頂卻全部是「🟢🔟 閒置（09:55 起）」，看不到「等 11 隻」或「等 12 隻」。10→11→12→10 的三次變更合計 **0 次 edit**。formatter 要有可顯示明細才附總數。有兩筆明細時，3 隻與 11 隻的對照均正確。 [顯示總數的條件](../plugins/telegram-http/onsen-visible.ts#L119) · [同文去重](../plugins/telegram-http/onsen-visible.ts#L405) |

以上重播能界定出錯條件，正式 transcript 中各條件的發生率未量測。

## 跑過的

### 上一輪反例與置頂實際字樣

| 重跑項目 | `8938d45` 的結果 |
|---|---|
| 單份、帶系統前言、兩份裸 XML、單列帶前言的合併交回 | 各扣對應 ID。雙隻由 2 歸 0，單則 stopped 的三個 ID 由 3 歸 0。也驗過 summary 後的 task ID、result 引述其他 ID、同列 tool result 與通知、queued_command 的兩個 text block。 |
| 完成與停止 | `completed`、`finished`、`failed`、`killed`、`stopped`、`cancelled`、`canceled` 七種終止值都歸零。單靠舊 summary 的完成，以及 completed 另提子工作未完，均歸零。成功或失敗的 TaskStop 均維持 1，收到 killed 才歸零。同步 Agent 省略 isAsync、啟動失敗均為 0。 |
| 通知來源與歷史重播 | 只 enqueue、明示或無來源的人類貼文、只供顯示的行、running 通知均保留原數。已知 ID 的喚回、失敗喚回、重播同一工具、帶 run ID 的舊交回、sidechain、同 SID 壓縮與分支回退均符合規則。上表列出重播身分不完整及非終止 summary 的例外。 |
| 新 SID、不可讀與長檔 | 舊 SID 行不會帶進新 SID。固定畫面 4 隻，缺主檔、首列只寫一半、零 bytes、只有摘要，依序顯示 **4、4、0、0**。另驗過切檔、截短、UTF-8 跨次追加、壞列修復、長時間沒有寫子檔、daemon 重建，以及單獨補換行後再改寫。 |
| 同隻數換名與明細查詢 | 主、子活動時間均不變，A 換 B 只 edit **1** 次，顯示 B 並保留主對話 phrase。同分鐘變秒數或明細端點設成 503 再恢復，共 **0** 次額外 edit、**0** 次明細 GET。真實 loopback feed 回 200→503→200→200，收到兩筆相同狀態，合計 1 send、1 pin、0 edit。 |
| 節流、權限與其他狀態 | 跨分鐘、正常交回各 edit **1** 次，沿用同一 message。首次 send、pin 均靜音。阻住明細端點時，同 chat 下一項在 25 ms 期限內完成。dismiss 後重播、群組、未允許私聊均為 0 次 Telegram 寫入。在線狀態、1–9 的 keycap、10 和 11 的 🔟、0 隻與失連都驗過。 |
| 舊畫面數與工作中主文矛盾 | 畫面 4 隻、可讀主檔 1 隻時，working 的數字與「等 1 隻子 agent」一致。閒置的前景 phrase、其他 shell 與 monitor 計數都保留。 |

固定台北時間 09:55，讓實際 `BackgroundAgents → observation → Drawer → Agent → StatusPin` 寫入本機 Bot API。0→1→2→3→3 共 1 次靜音 send、1 次靜音 pin、3 次 edit，三次都改 message 5001，最後一筆重複資料增加 0 次寫入。以下為其中兩筆完整正文，和連接器文件的標點相同。 [連接器置頂範例](../plugins/telegram-http/test-fixtures/status-bg-agents.md)

```text
🟢1️⃣ 閒置（09:55 起）· 子 agent：寫 MEXC 只掛單交易程式（最後動作 09:55）
🟢2️⃣ 閒置（09:55 起）· 子 agent：寫 MEXC 只掛單交易程式（最後動作 09:55）、核對報表（最後動作 09:55）
```

### Pull 成員與主狀態

- 兩版各跑一個實際 MCP connector，關閉畫面判讀和 take。閒置、派 A、只 enqueue、交回 A、派 B、切新 SID、派 C/D、雙隻合併交回，每版各 8/8 筆都已讀到新的主檔 mtime。候選版依序為 **0、1、1、0、1、0、2、0**，基準八筆的 background 均為 null。候選版在寫入合併交回後 1,461 ms 觀察到歸零。兩版前景八筆均 idle，`connector`、`held_item_ids` 均未出現，connector 自己的 Bot API 呼叫數均為 0。
- 另外各跑一個真正的 agent-inbox daemon，以程序內的測試身分讀取 127.0.0.1 的 inbox。HTTP 503 恢復後各收到 6 項，5 項依序透過 MCP 交付，1 項被去重，ACK 到 seq 6。重啟後兩版均從 6 接續，重送 0 項。
- 10 種主狀態 × 6 種隻數（0、1、2、9、10、11），**60/60** 的前景 state、wake 判斷與其餘 observation 欄位相同，各版 **60/60** 通過對應的 v1 checker。19 份 repo 畫面含 7 份實機擷取，**19/19** 的 regions、hash、menu facts、程式判讀、前景 state 與 observation 一致。上述案例均未見燈號以外的 pull 行為差異。 [主狀態組合](../plugins/telegram-http/screen-status.ts#L548) · [pull 入口](../plugins/telegram-http/server.ts#L2090)

### 上一輪的效能反例

合成主檔共 32 MiB，32,768 列，每列 1 KiB，壞列在 31 MiB 處。用 `strace` 計主檔內容讀取與 sidecar 內容開檔，另起程序量中位時間。兩個 commit 使用相同輸入，時間欄是本機候選版的結果。

| 操作 | `2aaa7e8` | `8938d45` | 候選版中位數 |
|---|---:|---:|---:|
| 新 reader 冷讀，5 次 | 每次 128 次讀取，32 MiB | 同左 | 47.863 ms |
| 不變輪詢 1,000 次 | 0 bytes | 0 bytes | 0.030 ms |
| 追加 142 bytes，1 次 | 270 bytes | 270 bytes | 0.631 ms |
| 壞列不動，輪詢 100 次 | 0 bytes | 0 bytes | 0.028 ms |
| 壞列後繼續追加，每次 1 KiB，共 5 次 | 163,840,000 bytes | 5,120 bytes | 0.066 ms |
| 1,000 個不相關且有 tool ID 的 sidecar，冷讀一次、熱讀 12 次 | 冷開 1,000 次，熱開 12,000 次 | 冷開 1,000 次，熱開 0 次 | 熱讀 0.036 ms |
| 1,000 個均缺 tool ID 的 sidecar，熱讀 12 次 | 開 12,000 次 | 開 0 次，仍檢查檔案狀態 | 8.491 ms |
| launch 已給 child ID，輪詢 100 次 | metadata 開 0 次 | metadata 開 0 次 | 0.034 ms |

### txmonster 逐檔全套

主機 `txmonster01-trx40-btoffice`，Bun 1.4.2。從兩個 commit 匯出完整樹、離線安裝相同 lockfile 的依賴，每個追蹤的 `*.test.ts` 各起一個 `bun test` 程序。使用 repo 內的測試目錄及本機替身。採計輪的 380 次實際 tmux 呼叫都經 runner，且含該測試專用的全域 `-S`。

| 版本 | Telegram 檔數 | Discord 檔數 | 通過 | 失敗 | 略過 |
|---|---:|---:|---:|---:|---:|
| `1310d50` | 253 | 5 | 2,005 | 59 | 11 |
| `8938d45` | 255 | 5 | 2,028 | 59 | 11 |

**258 個共同檔**的通過、失敗、略過數與具名失敗案例逐檔相同。候選版另兩檔 `background-agents.test.ts`（16 例）與 `onsen-idle-agents.test.ts`（7 例）共 **23/23，151 個斷言**。兩版的 onsen-visible 各 31/31、onsen-inbox 各 20/20、onsen-wake 各 19/19、onsen-take 各 24/24、onsen-take-daemon 各 40/40，後者含舊 server 回到 pull 的案例。 [生命週期測試](../plugins/telegram-http/background-agents.test.ts) · [置頂與 feed 測試](../plugins/telegram-http/onsen-idle-agents.test.ts)

每版有 **2 個跑到斷言的共同失敗**。observation 的 60 ms heartbeat 預期呼叫 1 次，實得 2 次。actions daemon 重啟案例預期 4 份訊息副本，實得 6 份。其餘 57 個失敗結果的環境限制列在下節。首輪曾受隔離環境的 tmux 子程序與 HTTP 綁定位址影響，校正測試環境後兩版完整逐檔重跑一次，上表只採這一輪。

## 跑不了的

- 每版有 **51 個**失敗結果在 fixture 建立受限檔名前攔下，分別為 `auth.json` 33、`mesh-credential` 12、`.env` 3、`.secrets` 路徑 2，以及其他 `*.credential` 1。另有 **5 個** fixture 需要 git push 才能建立測試 remote，**1 個**硬編碼在 repo 外的 `/tmp/w215-*` 建目錄。合計 **57 個**。包含 `onsen-pull-daemon.test.ts` 的原版 beforeAll，未執行的後續斷言不列入通過數。
- 每版 **11 個**測試自行 skip。1 個限 macOS／launchd，2 個依賴 Genesis clock shim，8 個需要 repo 外的標註畫面、JCS、Python checker 或 Jev 紀錄。
- 本次使用合成 transcript、repo 內畫面及 loopback。正式 Telegram、正式機與指定測試台均未連線。Claude Code 即時派工與 fleet-core 接收端未在此環境另跑。負責人提供的接收端結果獨立於上述本機數字。

## 要負責人定的問題

既定五條規則已足以判定本次退回。剩下一個文案問題請 Joey 定稿。只有畫面可讀、兩個名字都缺失時，置頂應如何寫出 10 隻以上的精確總數？目前 10、11、12 隻顯示同一行。

不能出版
