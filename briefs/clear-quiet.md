# 任務：Joey 下 /clear 之後，常駐程式不要把積著的交接、摘要立刻推進新對話

## Joey 原話
- 12-17 06:53Z（TG 9925，看著三明治大師的畫面）：「這怎麼沒有馬上執行」
- 9927：「/clear是無論任何情況是否任務到一半都絕對立即送進去執行的」
- 舊規則（12-06，TG 9023/9032）：/clear 只有一個意思，新對話不帶預設附加的東西（定錨、最近問答）；不准擋 agent 查歷史。

## 一手經過（sandwich-master，12-17 UTC）
- 06:52:52.610 telegram-bridge 收到 /clear（update 969032157）。
- 06:52:53.932 daemon 收到（person_message 90048, tg:18867）。
- 06:52:55.998 新對話的 transcript 已經有 `<command-name>/clear</command-name>`。06:52:56.195 舊 turn interrupted。**/clear 本身 3 秒內就執行了。**
- 06:53:09.698 `lanes: main gen 69775 (session 014d15c9…, clear)`。
- 06:53:19 daemon 把一則 `kind="handoff"` 的 channel 訊息推進新對話：13 個 did、「另有 21 件沒列出」的車道摘要、「信箱有 6 件等你決定」。新對話 06:53:21 開始一輪，react、reply、Bash、chat_history 全動起來。Joey 看到的是它還在跑，以為 /clear 沒生效，06:53:41 又送一次 /clear。
- 06:53:45 `lanes: session_start of gen 69775: 5 item(s) held with interrupted work, 6 closed after two cuts`（lanes-main.ts:1343 附近）。被中斷那一輪綁著 bound=[18852,18853,18864,18865]，其中 18864、18865 是 Joey 在 /clear 前一分多鐘傳的。
- 同時，connector 回給 Joey 的「已清」那則，06:53:19 寫進 Onsen，但 bridge 3 秒內沒回報送出（pending），所以 Joey 當下沒看到確認。

## 要做的
1. **Joey（person）送的 /clear 一執行，新對話就是乾淨的**：
   - 積著的車道交接、摘要（digest）、信箱決定卡、被中斷那一輪 held 的項目，都不主動推進新對話。
   - 等 Joey 下一則訊息進來時，照現有規則跟著那一則一起送（rides）。
   - 東西不能丟。open-handoffs、ledger、mailbox 照舊可查，agent 自己去查一樣查得到。
2. **/clear 之前 Joey 自己傳的、被那一輪綁著還沒答完的訊息**（例如上面的 18864、18865）：不要在 /clear 後自動重送。在 journal 記成 /clear 結掉（給一個明確的 reason），他之後的訊息照常。
3. **反射線、讀信線**照常跑，跟 /clear 無關。只是它們 handoff_main 的東西一樣先不推，等 Joey 下一則。
4. **/clear 本身照舊**：最高優先、不排隊、確認生效、沒生效就再按。不要因為這次修改讓 /clear 變慢。
5. 看一下 connector 回「已清」那則有沒有因為等 bridge 而晚到。如果有可以直接改善的（例如它晚於推進新對話的東西），一起修；改不了就寫原因。

## 怎麼做
- 只在 `~/codex-dev/sm-stall` 的分支 `clear-quiet`（從 `rel-1.59.61` 開）裡改，小步 commit，不要 push、不要併 main。
- 找相關程式：`server.ts:1104` 附近（connector 的 /clear）、`lanes-main.ts` 的 `b.source === 'clear'`、session_start 的 held 處理（1343 附近）、把 handoff／digest 推給主線的地方。
- 先寫一個重現這次經過的測試（/clear 時有 held 項目、有積著的 handoff 和 digest，/clear 後 30 秒內主線不能收到任何 channel 推送；Joey 下一則來時要跟著送）。修前紅、修後綠。
- 測試：`cd plugins/telegram-http && TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun/bin/bun test <相關檔>`。跟 /clear、002w、wo200、wo142、lanes-main、connector 有關的檔都要跑。全套最後我跑。
- 不要碰任何正在跑的 daemon、agent 資料夾，不要對任何人或 Onsen 送東西，不要讀或印憑證。

## 回報
最後一則要有：
- 改了什麼（檔案／函式）
- commit 清單
- 新測試修前修後
- 跑過的測試和數字
- 做不到的和原因
- 要我定的事
