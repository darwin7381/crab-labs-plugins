# 任務：Joey 下 /clear 之後，他要馬上看到已清；新對話不帶預設附加的東西

## Joey 原話（照字面做，不要自己加規則）
- 12-17 06:53Z（TG 9925）：「這怎麼沒有馬上執行」
- 9927：「/clear是無論任何情況是否任務到一半都絕對立即送進去執行的」
- 9930：「別自作聰明搞壞東西喔我他嗎他需要什麼講的非常清楚了喔」
- 12-06（TG 9023/9032）：/clear 只有一個意思：新對話不帶預設附加的東西。不准擋 agent 查歷史。

## 一手經過（sandwich-master，12-17 UTC）
- 06:52:52.610 bridge 收到 /clear。06:52:53.932 daemon 收到（tg:18867）。06:52:55.998 新 transcript 已有 /clear，06:52:56.195 舊 turn interrupted。**/clear 本身 3 秒就執行了，這一段保持不變。**
- **但 Joey 一直沒看到「已清」**：connector 的回覆和 Onsen Action 2600 要到 06:53:19 才做出來（log：`connector: /clear 18867 in chat …: no restart line …`），比實際清掉晚 23 秒；寫進 Onsen 後 bridge 3 秒內也沒回報送出。釘選的狀態訊息還停在「執行中・思考中（14:4x）」。
- 06:53:19 daemon 推一則 `kind="handoff"` 進新對話，內容是「車道摘要」（13 件＋另有 21 件）加上「信箱有 6 件等你決定」清單，新對話立刻開始一輪。

## 只做這三件
1. **/clear 保持立即執行**：不管主線在做什麼，照現在的做法（中斷、送 /clear、確認生效、沒生效就再按）。不能因為這次修改變慢。加一個測試鎖住：從 daemon 收到到 /clear 送進 TUI 不超過現在的時間。
2. **清掉的那一刻就讓 Joey 看到**：connector 確認 /clear 生效時，馬上送回覆、做 Onsen Action，並更新釘選的狀態訊息，不要再晚 20 多秒。查清楚這次為什麼晚到 06:53:19 才做（等什麼、被什麼擋住），修掉那個等待。
3. **新對話不帶預設附加的東西**：/clear 後第一次送進新對話的東西，不附「車道摘要」和「信箱有 N 件等你決定」清單（就是平常跟著送的 digest／rides 那一段）。這些照舊留在 ledger、open-handoffs、信箱，之後照現有規則跟著下一次送達出去，agent 自己也查得到。

## 不准做的
- 不准丟、關閉、延後任何訊息或交接本身。Joey 的訊息（包括 /clear 前那幾則）、車道交接、同事的訊息，送不送、什麼時候送，照現有規則，一行都不要改。
- 不准擋 agent 查歷史。
- 不准改 /clear 以外的路徑。

## 怎麼做
- 只在 `~/codex-dev/clear-quiet`（分支 `clear-quiet`）裡改，小步 commit，不要 push、不要併 main。
- 相關程式：`server.ts:1104` 附近（connector 的 /clear 與回覆）、`lanes-main.ts` 的 `b.source === 'clear'`、把 digest／handoff 推給主線的地方。
- 先寫重現測試（修前紅、修後綠）：(a) /clear 生效後 N 秒內就有回覆和狀態更新；(b) /clear 後第一則送進新對話的內容不含車道摘要和信箱清單，但交接本身照送。
- 測試：`cd plugins/telegram-http && TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun/bin/bun test <相關檔>`。跟 /clear、002w、wo142、wo200、lanes-main、connector、digest 有關的檔都跑。全套最後我跑。
- 不要碰任何正在跑的 daemon、agent 資料夾，不要對任何人或 Onsen 送東西，不要讀或印憑證。

## 回報
最後一則要有：
- 這次晚 23 秒的原因
- 改了什麼
- commit 清單
- 新測試修前修後
- 跑過的測試和數字
- 做不到的和原因
- 要我定的事
