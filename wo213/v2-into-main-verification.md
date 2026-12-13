# Chiron take 合併驗證

基準為 telegram-http 1.59.52（`657b03b`），take 母版為 `7905b66`。分支起點 `0cfd75d` 包含任務 brief。合併提交 `b32b3f5` 的第二個 parent 就是指定的 take 母版。版本維持 1.59.52。runner 負責推送這個分支，Sonn 後續整合 1.59.53。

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

## Call 17781 的交接範圍

比對 `657b03b`，`lanes.ts` 的 `readJsonl`、`readJsonlFile`、`loadState`、`saveState`、`appendJsonl` 及 `lanes-state.ts` 的 `Journal.write` 函式內容逐位元相同。v2 的功能會呼叫既有 API 記錄新的事件。

| 路徑 | v2 增加的整檔讀取 |
| --- | --- |
| `ledger.jsonl` | 新增的直接讀取在 `onsen-take-daemon.test.ts`，驗證批次紀錄。正式程式的批次摘要新增 `ledger_query(text=事件編號)` 提示，實際查詢會間接使用原本整讀帳本的 `ledgerQueryTool`。 |
| `routing.jsonl` | 新增的直接讀取在 `onsen-take.test.ts`，驗證分流列。 |
| `lanes.jsonl` | 差異中新增整檔讀取為零。以上三個檔案在正式程式新增的直接整讀與 `readJsonl` 呼叫均為零。 |
| `lanes/state.jsonl` | `onsen-resume.ts` 的 `restoreLines` 只在既有收據不足以補回舊續接文字時掃描。另一路在 `lanes.ts` 的 `savedMainCall`，重試時用 `Journal.load(at)` 整讀日誌，按時間重建提交當時的 claim。`Journal.load(through)` 仍需讀整檔才按時間篩選。這兩條路徑交給 Sonn 與記憶體分支一起檢視。 |
