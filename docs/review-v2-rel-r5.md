# 走領副本換版審查 R5

**判定為不能換。** 在本機 Fleet Core 0.42.5 上，一般引用寫進了未領取的 Call，首切也放過了會改變收件內容的舊編輯。另有舊 FIFO 在 take 失去確認後前進，以及換模型失敗卻回報完成的實例。這四條路徑足以擋下 chiron、lab-relay 換副本及下一位成員首切。

審查對象為 `origin/chiron/v2-rel@1142a12`。既有副本基準為 `dbd8fd1`（1.59.17），主線基準為 `4292a73`（1.59.18）。候選版相對兩者分別有 40、92 個檔案不同。合併點 `2957458` 的主線父提交 `7642531` 比指定主線多一筆 codex-runner README，以下主線數字均取自 `4292a73`。

## 一、首切漏列舊編輯與未完成附件

| 舊副本停機時唯一的 FIFO 紀錄 | `dbd8fd1` | `1142a12` 與實際後果 |
|---|---|---|
| `k=s, state=idle` | 列入在途，等待 | 如預期開始 take |
| `k=e, kind=edit_delivered` | 列入在途，游標 0 | 未告警即開始 take。舊紀錄 279 bytes，Core 收到一筆 `/events` 並連到原訊息 8，游標越過該行到 511 |
| `k=e, kind=edit`，原 Telegram 訊息已建立待交付的 Item | 等待，保持原文 | Core 接受舊編輯、建立 `person_edit`，把 waiting Item 22 更新成編輯後的文字。游標 0 → 232 |
| `k=m, fw=1`，文件上傳中斷後重啟 | 等待，游標 0 | `files_lost=1`，游標 0 → 380。Core 訊息 41 留下檔名，送入的 `attachment_file_ids` 為空。這一筆的 Onsen 附件無法從 FIFO 重試 |

首切把所有 `e` 和 `m` 都略過。`edit_delivered` 由實際交給 agent 或替換排隊內容的路徑產生，是一張交付回執。`edit` 還可改動待交付內容。附件案例沿用舊版重啟後只存中繼資料的行為，候選版讓該行在切換人看到之前就結案。以上均有 Core 收件或游標證據。 [首切分類](../plugins/telegram-http/onsen-client.ts#L728) · [編輯交付](../plugins/telegram-http/onsen-edit.ts#L97) · [交付回執寫入](../plugins/telegram-http/onsen-client.ts#L1802) · [附件重啟處理](../plugins/telegram-http/onsen-client.ts#L936)

另測舊 `k=w, source_kind=peer_call, target=main_now`。候選版送出該行後游標 0 → 267。相同種類在 pull 對照會將 Call 16 從 `queued` 推到 `accepted`。在 take，Core 保存 wake 但略過它的舊路狀態轉換。查本機資料庫，Call 14 只有原始 `queued` 事件，API 所見的 `accepted` 來自 Item 的新 claim。若舊路只留下這筆交接證據，切換人也看不到它。見 `fleet-core@92ea8ef` 的 `app/onsen_calls.py` 第 712 行。

兩版各測 24 種 FIFO 輸入，包括 15 個已知種類、各種編輯、Call 標記、未知種類、壞 JSON 及截斷尾行。候選版仍攔下舊 `d/r/blocked/a`、舊同行及排程 `c`、無法辨識的行。另各測 8 種排程帳本與 inbox 快照。待送及 404 尚未封存的結果會擋，200 與已封存 404 會放行。inbox 待交付、單獨的 ACK 缺口及壞 JSON 都會擋，檢查前後 8 份檔案逐位元組相同。 [排程結果判定](../plugins/telegram-http/onsen-client.ts#L164) · [配對 inbox 檢查](../plugins/telegram-http/onsen-inbox.ts#L105)

## 二、等待 take 時的新寫入、舊 FIFO 與 ACK

用真正的 telegram-http 與 agent-inbox，兩端都選 take。啟動前留下舊投遞、同行 Call 結果、排程結果，以及 `last_seq=8, acked_seq=7` 的未交收件。reply 與 send_to_agent 經 MCP，notify 由停放訊息 watchdog 觸發。

| `take_ready=false` 時的觀察 | `dbd8fd1` | `1142a12` |
|---|---:|---:|
| 新 reply／同行訊息／notify 成功進 Core | 0／0／0 | 1／1／1 |
| 領件／舊投遞或結果寫入／舊 inbox ACK | 0／0／0 | 0／0／0 |
| 舊 FIFO 前綴、游標、inbox 快照相同 | 是 | 是（原 FIFO 596 bytes） |

冷啟動通過，但 **進行中的 HTTP 請求能在暫停後推進舊游標**。用真正的 `OnsenClient`、`TakeMode` 與 Core，先在 ready 時送舊 `d`。Core 已存妥，測試暫留其 200 回覆，注入 `409 not_current_connector` 使同一個 mode 暫停，再釋出回覆。候選版在 ready 仍為 false 時由 0 推至 181，舊版由 0 推至 183。兩版均未送下一行。問題發生在 200 返回後的本機提交，出站前與下一輪的檢查都攔不到。此例的投遞已存入 Core，觀察到的違規是游標前進。 [送前閘門](../plugins/telegram-http/onsen-client.ts#L875) · [批次回覆後寫游標](../plugins/telegram-http/onsen-client.ts#L1437) · [舊 inbox 停領](../plugins/telegram-http/onsen-inbox.ts#L287)

兩個沿用舊版行為的邊界也影響這次操作。

- **復用舊狀態目錄。** 若磁碟已有同名成員的 `take-preflight`，後來又出現舊投遞與 ACK 缺口，兩版都略過整個配對檢查。候選版變成 ready，發出舊 `/deliveries/batch`，游標 0 → 401，ACK 檔仍是 7／8。這與第一次使用乾淨目錄的結果不同，適用於回退到 pull 後又使用同一份狀態的副本。 [首切標記讀取](../plugins/telegram-http/onsen-take.ts#L81) · [配對檢查](../plugins/telegram-http/server.ts#L433)
- **非 Onsen 送件路徑。** 用本機替身將 roster 指向 mailbox 型身分，兩版在未 ready 時都回報同行訊息已送達。各出現一次 BTCC `/api/comms/log`、mailbox `/inject`、`/api/comms/log-status`，Onsen 同行寫入為 0。這是新訊息，舊 FIFO 與 ACK 都未動。若 99（二）要求等待期所有新送件只經 Onsen，現有 mailbox 特例也超出範圍。 [選擇寄送路徑](../plugins/telegram-http/server.ts#L2572) · [mailbox 特例](../plugins/telegram-http/onsen-inbox.ts#L61)

## 三、一般引用會填進未領取的 Call

**兩端都開 lanes 仍可發生。** 配對 daemon 保持 `take_ready=false`，寄件人手上沒有該 Call。用 Core 的收件寫入函式先存好原收件 27，暫緩建立其 Call。候選版查詢 BTCC 編號得到 200 空陣列，因而選用裸數字。此時以 Core 自己的補建函式為同一筆收件建立 Call 13，然後讓 MCP 的一般引用繼續送出。Core 收到 `payload.reply_to_id=13011394`、`refs.call` 缺席，仍將引用文字寫入 Call 13 的 `result.body.text`。送件工具回成功，舊 FIFO 與 ACK 未動。另一個獨立排序也把一般回覆寫入 Call 10。

這是查詢與寫入之間的競態。Core 的 `/send` 允許在 Call 索引暫缺時先存收件，之後能補建。接收回覆時，Core 會用裸數字及反向寄收件人找 Call。daemon 只看 `refs.call` 是否存在來決定是否在暫停時放行。符合一般引用意圖與具有寫結果的效果可以同時發生。見 `fleet-core@92ea8ef` 的 `app/onsen5.py` 第 279 行及 `app/onsen_calls.py` 第 384、487、861 行。 [引用編碼](../plugins/telegram-http/onsen-inbox.ts#L434) · [送件閘門](../plugins/telegram-http/server.ts#L2229)

**配對設定不一致時不必製造競態。** Telegram 開 lanes、agent-inbox 關 lanes，兩者仍選 take。這條 MCP 路徑選 `fleetDeps`，直接傳裸數字，跳過引用判定。Call 7 早已存在且結果為空。引用 29171468 後，Core 寫入該回覆為結果，工具回成功。舊版在相同設定與暫停狀態會拒絕送件，結果保持空白。若部署保證兩端都開 lanes，前一段的補建案例仍成立。 [MCP 入口](../plugins/telegram-http/server.ts#L2878) · [預設寄件依賴](../plugins/telegram-http/server.ts#L2334) · [送入 Core 的引用](../plugins/telegram-http/server.ts#L2643)

正向對照中，普通訊息可成功引用。引用已被索引、自己未持有的 Call 8 時使用 `mesh-26126980`，傳送成功且結果保持空白。既有回歸測試也覆蓋有持有證據的 main／lane 回覆會帶 `refs.call`，以及具名結果在未確認時會被擋。 [四個 daemon 回覆案例](../plugins/telegram-http/onsen-reply-ref-daemon.test.ts#L137) · [依回合核對 Call](../plugins/telegram-http/lanes.ts#L5915)

## 四、模型回執、全域設定與 transcript

| 條件 | 重現結果 | 版本歸屬 |
|---|---|---|
| 真 Core 發一筆新鮮的 Telegram `/model opus` control Item，沒有唯一可綁定的主 pane | 先後收到「正在換成 opus」與「沒送：找不到唯一的主對話 tmux pane」。Item 5 卻收到 HTTP 200 `completed`。manifest 仍為 `model=sonnet`，沒有 override | 候選版的 take 回執。未綁定時略過 `switchResult`，外層把已處理指令結為完成 |
| session scope 下要求 `opus`，主 transcript 證實只換本 session，另一寫入者同時把共用預設設為 `opus[1m]` | 主 pane 只收到一次 `/model opus`，本地 override 正確。清理時卻把另一寫入者的全域 `opus[1m]` 改回 `sonnet`。換成寫入 `haiku[1m]` 的對照會保留，其他設定也保留 | 候選版與指定 main 均重現。清理時剝掉 context window 後再比對目標 |
| 同一條主 transcript 依序寫入兩個有效的成功回覆，先 `sonnet` 後 `opus`，兩者時間戳同一毫秒 | 一次讀兩筆、分兩次讀，都持久化較早的 `sonnet`。第二筆晚 1 ms 則正確寫 `opus` | 候選版與指定 main 均為 2／2 同毫秒重現。這是兩版共有的排序規則，實際 TUI 發生頻率未量測 |

第一列中的人可看到明確失敗，Core 裡的終態卻無法說明要求未執行。後兩列分別使用公開的模型控制入口搭配 pane 替身、以及真正的 `MainModelTranscript` 讀寫本機 JSONL 和 manifest。 [回執掛接](../plugins/telegram-http/channel-bot-control.ts#L1427) · [Item 結案](../plugins/telegram-http/server.ts#L748) · [驗證後結案](../plugins/telegram-http/onsen-claims.ts#L211) · [共用設定還原](../plugins/telegram-http/channel-bot-control.ts#L544) · [成功紀錄排序](../plugins/telegram-http/model-transcript.ts#L74)

有唯一主 pane 時，候選版的忙碌驗收涵蓋 Telegram 按鈕、Telegram 指令、網頁指令、送鍵失敗及中途重啟，共 5／5。成功時等主 transcript 並寫 override，失敗及重啟分別回報 `not_applied`、`cut`。主 pane 綁定、模型指令、模型控制、transcript 四檔在候選版與 main 各 30／30，包含真 tmux 的分割 pane 與同步輸入。 [走領模型案例](../plugins/telegram-http/onsen-take-daemon.test.ts#L2524) · [主 pane 綁定測試](../plugins/telegram-http/main-pane-binding.test.ts)

## 跑過的

txmonster01-trx40-btoffice，Linux x86-64、Bun 1.4.2。依各 ref 的 Git 檔案清單，從各 plugin 目錄逐檔執行 `bun --no-env-file --no-install test ./<檔案>`。合計 792 個檔案執行，每版均含 Discord 的 5 檔。候選比既有副本多 4 檔模型測試，比 main 多 5 檔走領與相關測試。下表取每檔最後一次完整執行，個別案例的單獨複驗不加回。

| ref | 測試檔 | 通過 | 失敗 | 略過 | 案例合計 |
|---|---:|---:|---:|---:|---:|
| 既有副本 `dbd8fd1` | 263 | 2,453 | 3 | 11 | 2,467 |
| 主線 `4292a73` | 262 | 2,173 | 2 | 11 | 2,186 |
| 候選版 `1142a12` | 267 | 2,496 | 3 | 11 | 2,510 |

首輪使用各提交的原始檔案與本機相依套件，通過／失敗／略過依上表順序為 2,304／80／11、2,023／78／11、2,346／80／11。部分 setup 因禁止的檔名或寫入路徑先失敗，會少註冊案例。重跑失敗檔時，在一次性測試副本將假身分等測試檔名及固定暫存位置換成隔離路徑，並讓 tmux 的私有預設 socket 與顯式 socket 指向同一處。保留原測試斷言，每次實際執行 tmux 都帶本件的 `-S`。套件與該分支的程式碼均未改動。

| 最後一次整檔執行仍失敗的案例 | 既有副本 | 主線 | 候選版 | 觀察 |
|---|---|---|---|---|
| `onsen-observation` 舊 heartbeat | 失敗 | 通過 | 失敗 | 單獨複驗三版均為預期 1 次、收到 2 次。sender 與測試在三版相同，剛好 60 ms 仍可重送 |
| `onsen-status-wo165` 無 session 時選最新 transcript | 通過 | 失敗 | 失敗 | 預期選 `other.jsonl`，實得 `new-session.jsonl`。依檔案 mtime 選取。單獨複驗為既有副本、主線失敗，候選通過 |
| `onsen-step3-daemon` 辨識 PID 重用 | 失敗 | 失敗 | 失敗 | fixture 填 macOS 的文字啟動時間，Linux 讀 `/proc` 數值，等 `pid_reused` 逾時 |
| `onsen-take-daemon`，忙碌 main 的晚到 GET、有另一個 PID | 失敗 | 無此案 | 通過 | 既有副本與候選的單案複驗都通過。候選整檔 147／147，`onsen-take.test.ts` 179／179 |

- 候選版的 3 個整檔失敗案例都在至少一個基準版本重現。另逐一驗證各 ref 的 `tools/canaries.txt` 檔案與字串，既有副本 379／379、主線 377／377、候選版 379／379。
- 本機整合使用 `fleet-core@92ea8ef`、PostgreSQL 17.11。HTTP 健康檢查回報 0.42.5、資料庫連通、repairs OK。候選版 11 組、既有副本 9 組，共跑 20 組配對 daemon 情境，另測在途 200／409、快照與模型排序。所有成員、Call、收件與設定均是本機測試資料。只連 `127.0.0.1`，本件的兩個拋棄式資料庫結束後剩 0 個。

## 跑不了的

- 每版有 11 案被測試自行略過。8 案需要 Chiron 的螢幕標註、錄製範例、題庫或狀態檢查器，2 案需要指定路徑的 Genesis clock shim，1 案需要 macOS launchd／lsof 環境。
- Core 的指定 Git 版本已跑。完整鎖版環境缺 FastAPI 0.162.4 與 Uvicorn 的 standard 選用套件，本機使用 FastAPI 0.162.0、Uvicorn 0.54.0 基本 HTTP server 以及 asyncpg 0.32.0。真 Claude TUI、外部 Telegram、測試台與正式副本不在本輪連線範圍，也未讀取兩個正式副本的佇列。

## 要負責人定的問題

1. Chiron／Sonn 如何處置現存的編輯交付回執、會改動 Item 的舊編輯、未完成附件與僅有 wake 的交接？已用過的狀態目錄再次從 pull 切回時，哪一次檢查能授權重用首切標記？
2. Core 與 connector 採用哪個能在同一筆寫入表達「只引用」的協定？普通回覆要保留原 Item 的連結，且補建 Call 或配對 daemon 設定不同時，也不能寫入結果。
3. 99（二）的游標凍結如何處理已被 Core 接受、回覆晚於暫停的舊請求？等待期間，BTCC mailbox 型身分是否有新送件例外？
4. 無主 pane 的模型指令應以哪個未套用終態結案？共用預設的同系列不同 context window，以及同毫秒的兩次主對話選擇，是否一併回修 1.59.18 主線？

不能換
