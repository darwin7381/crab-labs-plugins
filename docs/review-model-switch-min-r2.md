# 換模型最小版 1.59.18 複審

**1.59.18 不能出版。** 在 txmonster 的兩個原生 Claude Code 對話中，Joey 的一條 `/model opus` 讓主格和旁格都從 Sonnet 5.5 換成 Opus 5.5。在三種交付情形中，指令結案後 Joey 收到 0 則回覆。上次會在上線時換模的兩種舊 TG 指令，這次各得到一則重送提示，主對話下一回合仍用 Sonnet。

待審版為 `origin/chiron/model-switch-min@51e047d`，基準為 `1310d50`。逐項對照上次審 `3f3308d` 的報告（`e69f4e0`），涵蓋其後 7 個修正 commit。以下原始碼行號均指待審版。Onsen 接受數取自本機收件服務，TG 送達數取自 Bot API 替身實際發出的訊息 ID。

## 仍會換錯模型或送鍵到旁格

1. **tmux 同步輸入會把一次換模送進兩個對話。** 同一視窗開兩個原生 2.1.322 TUI，各有自己的 session、PID、登記、JSONL。只有主格 `%0` 連 connector 的 MCP，健康檢查記 1 條通知串流。焦點在旁格 `%1`，視窗開啟 `synchronize-panes`。送一條新的 TG `/model opus`，200 前收到「正在換成 opus」，之後收到 ✅。兩份 JSONL 各從 0 筆變成 1 筆成功。關掉同步後逐格送下一回合，兩格的模型 API 請求都從 `claude-sonnet-5-5` 變成 `claude-opus-5-5`。記錄每格按鍵的對照實驗中，同步關閉時旁格收 0 鍵，開啟時主、旁格各收到一次完整指令與 Enter。整段沿用同一 tmux server 和兩個 pane PID。程式驗出正確的主格，tmux 仍按視窗設定複送輸入。[驗格](../plugins/telegram-http/pane-look.ts#L115) · [送出指令](../plugins/telegram-http/channel-bot-control.ts#L133) · [送出確認鍵](../plugins/telegram-http/channel-bot-control.ts#L143)
2. **同一成員換了 bot，舊名稱仍能叫本機換模。** 讓收件 bridge 和成員的 endpoint 一起由 `fixture_bot` 改為 `new_fixture_bot`，connector 繼續執行。先前它已查過舊名稱。再把一則明寫 `/model@fixture_bot haiku` 的私訊 update 交給新 bot 的 bridge 路由。bridge 保留了全文，pull ACK 到第 3 筆。處理這筆時 connector 查 endpoint 0 次、交付普通文字 0 筆，主格收到一次 `/model haiku`，override 成為 Haiku，回了通知及 ✅。名稱快取可沿用 600 秒。對照同一條路徑，名稱穩定時 `/model@other_bot opus` 在兩版都只交付普通文字 1 筆、送鍵 0 次。測試從 bridge 已取得的 update 開始。[bridge 切換其成員的 bot](../plugins/telegram-http/telegram-bridge/telegram-bridge.ts#L219) · [保留原文](../plugins/telegram-http/telegram-bridge/inbound.ts#L395) · [收件名稱判斷](../plugins/telegram-http/server.ts#L595) · [快取期限](../plugins/telegram-http/server.ts#L674)
3. **兩個 session 同時換模，第三個對話繼承了 Opus。** 同機兩個原生 2.1.322 TUI 在不同工作區，共用起始值為 `sonnet` 的設定。兩個獨立控制行程都用預設的 session scope。A 收到 `/model opus`，CLI 寫入 `opus`，B 隨後收到 `/model haiku`，取到的還原值便是 `opus`。B 的 CLI 寫入 `haiku` 後，先讓 A 結束驗證，設定仍為 `haiku`。B 接著驗證成功，將設定還原為 `opus`。A、B 各收到一則通知和一則 ✅。兩者正常完成後才啟動第三個未帶 `--model` 的原生對話，它的第一個 API 請求實際使用 `claude-opus-5-5`。此例用讀屏等待控制先後，兩份模型預設寫入都由原生 CLI 完成。切換鎖只存在各自的行程，還原值會取到另一個 session 的暫時值。[讀取與還原共用設定](../plugins/telegram-http/channel-bot-control.ts#L543) · [切換鎖](../plugins/telegram-http/channel-bot-control.ts#L575) · [結果回覆前還原](../plugins/telegram-http/model-control.ts#L146)

## 一條 TG 指令最後 0 則回覆

| 收件路徑 | 本機故障及恢復 | 實際結案結果 |
| --- | --- | --- |
| 普通 pull 的交付入口，新的無參數 `/model` | 未設 tmux 時，唯一的「沒送」訊息寫入被拒 1 次。另用已設 tmux 及負責人的 connector，建立選單 Action、寫備援文字各被拒 1 次。兩組都在重交前恢復。 | 兩組第一次都是 200、`handled_here=true`，重交都是 200、`duplicate=true`。各有 **0 個已建立的 Action、0 則被接受的文字**。同樣的選單情境經實際 inbox daemon 再跑一筆，pull ACK 至 1，恢復後重交仍為 duplicate。無參數的回覆走一般答覆函式，寫入錯誤只記 log，交付仍寫成完成。[回覆分流](../plugins/telegram-http/server.ts#L599) · [寫入錯誤](../plugins/telegram-http/server.ts#L509) · [結案](../plugins/telegram-http/server.ts#L4847) |
| take 成員，新的 `/model opus` | 第一筆在查詢會話時遇到一次 503，下一次查詢即恢復。第二筆的通知寫入初次及兩次重試均回 403。故障都已解除，隨後再送一筆相同文字的新指令。 | 前兩個已領取的 Item 各回報一次 `not_applied`，本機 Item 服務將它們轉為 `cancelled`，各接受 **0 則**。第三筆轉為 `completed`，接受 **2 則**。take 的 `finally` 在首則通知失敗後仍送出終止結果。[領取](../plugins/telegram-http/server.ts#L607) · [回報結果](../plugins/telegram-http/server.ts#L630) · [Item 狀態轉移](../plugins/telegram-http/test-fixtures/onsen-items.ts#L123) |
| 舊 TG 指令的重送提示，經過出站 bridge | Onsen 收下 1 則提示。實際 bridge 出站程式呼叫本機 Bot API 替身的 `sendMessage`，只這一次回 403。bridge 回報 `failed`，TG 訊息 ID 為空。 | connector 已取得 `failed`，仍回 200、`handled_here=true`。恢復後重交得 `duplicate`，本筆 **Onsen 1 則、TG 0 則**。對照下一筆舊指令，同一 bridge 得到 `sent`，TG 收到 1 則。[bridge 的終止回報](../plugins/telegram-http/telegram-bridge/outbound.ts#L189) · [connector 處理 failed](../plugins/telegram-http/onsen-connector.ts#L213) · [通知寫入的回傳值](../plugins/telegram-http/server.ts#L519) |

## 上次 8 項 P1 的逐項複驗

| 上次的重現 | 判定 | 在 `51e047d` 量到的結果 |
| --- | --- | --- |
| 啟動時首次 pull 交付舊 `/model` | 修好 | 原生主對話先完成一個 Sonnet 回合。普通及明寫給本機 bot 的指令各在兩個 daemon 啟動前排隊 1 小時。兩組各 ACK 1、回重送提示 1 則、成功列 0 筆，既有 override 保留，前後兩個 API 請求均為 Sonnet。另用雙 daemon 交付缺 `sent_at` 的一筆，也只回一則重送提示。[啟動切點](../plugins/telegram-http/server.ts#L597) · [三種舊件](../plugins/telegram-http/model-command-daemon.test.ts#L37) |
| 舊上限選項接上 Help 頁尾，啟動 poll 按 Enter | 修好 | 空框、草稿、模型選單、既有確認框、真正上限選單及舊選項下方的 Help，啟動監看六組均 0 鍵。TG 在混合畫面得到含 Help 的拒絕，仍 0 鍵。完整上限選單才收到一次 Stop 的 Enter，回空框後收到一次指令與 Enter。[辨識整塊選單](../plugins/telegram-http/model-control.ts#L25) · [啟動 poll](../plugins/telegram-http/model-control.ts#L136) |
| 主格登記缺失，只剩旁格登記或讀到未綁格的 transcript | 原重現修好，仍有同步輸入送到旁格 | 同一工作區兩格，只有主格持有 MCP。移走主格登記，兩格各收 0 鍵，收到通知及「找不到唯一的主對話」。再向旁格 JSONL 寫入新成功，manifest 保持原值。另用夾具將 tmux 外的行程列入對端 PID，驗格仍回空，它的成功也未寫入。同步視窗的兩格實測見上文。[比對 peer](../plugins/telegram-http/onsen-status.ts#L1344) · [驗格後讀 transcript](../plugins/telegram-http/model-control.ts#L78) |
| `/model@別的bot` 被當成本機指令 | 固定名稱修好，換 bot 後仍會換錯 | 正常外部名稱經 bridge、pull、MCP 原文交付，override 保留。大小寫混合的本機名稱可換模。變更目前收件 bot 後，快取中的舊名稱仍使主格收到 Haiku。[名稱比對](../plugins/telegram-http/server.ts#L595) |
| 最後一次驗格後重建 tmux server，重用 `%0` | **接受** | 刻意在最後讀屏和送鍵之間重建私有 server，新 session 的 `%0` 仍收到指令。一般切格、切窗和讀屏前重建的隔離測試通過。[綁定測試](../plugins/telegram-http/main-pane-binding.test.ts#L10) |
| 200 後驗證中重開，或唯一結果被拒，重交後 0 則 | 原兩例修好，另有三條 0 回覆路徑 | 主格收鍵後扣住成功列，connector 重開前已接受「正在換成 haiku」1 則，重交為 duplicate。另一組只拒絕成功結果第一次寫入，初次通知在 200 前，結果以同一訊息鍵再寫成功，合計 3 次嘗試、2 則接受。上表列出其他結案方式。[先寫通知再開始工作](../plugins/telegram-http/channel-bot-control.ts#L1422) · [重交測試](../plugins/telegram-http/model-command-daemon.test.ts#L50) |
| 還原舊 UUID、新檔末尾放舊列、切點同毫秒 | 修好 | 寫入 Opus、Haiku 後再追加原封不動的 Opus，現況和 override 保持 Haiku。新檔先放當次 Opus、尾端放 2020 年 Haiku，連讀兩次都是 Opus。啟動同毫秒的還原列及更早的列均保留既有 override。原生 `--resume` 同一 session 的成功列前後各 1 筆，UUID、時間相同，新監看行程讀出 Opus，保留部署時的 override。[按成功時間取最新](../plugins/telegram-http/model-transcript.ts#L74) · [採用時間門檻](../plugins/telegram-http/model-transcript.ts#L125) |
| 比對 manifest 後、rename 前手改登記 | **接受** | 在這個間隙把 `model=haiku, marker=2` 寫入，最後仍讀到 `model=sonnet, marker=1` 加 Opus override。[最後比對](../plugins/telegram-http/atomic-json.ts#L30) |

## 上次 P2、P3 與其餘已定項目

| 項目 | 判定與實測 |
| --- | --- |
| 確認目標換行或截斷 | **修好。** Yes 標籤換行藏住 `(1M context)`、標籤有省略號、問題中的目標跨行，三組均只送原指令與 Enter，確認框另收 0 鍵。不同模型及不同 context 的確認也通過。[確認目標](../plugins/telegram-http/model-control.ts#L42) |
| 輸入框已有字元 | **單一 `│` 修好。只有空格仍會送鍵，可以之後。** 重播原 `│` 草稿收到拒絕、0 鍵。另在原生 2.1.322 空框實打 1 個空格，游標欄由 2 到 3，讀屏判 `idle`。這時 TG 要求 Opus，原生確實切成 Opus，收到 2 則回覆。此例違反「任何字元不打」，觀測到的模型正是該筆要求的值。[輸入框去除空白](../plugins/telegram-http/screen-status.ts#L238) |
| 當次成功寫入同一路徑的新 inode | **修好。** 送出後替換 JSONL，再寫同主線的當次 Opus 成功，送鍵 1 次、override 為 Opus、結果 ✅。同 session 重連仍可確認，換成另一個 session 則收「沒換成」。[送出後的讀取](../plugins/telegram-http/model-control.ts#L179) |
| session scope 還原整機預設 | **單一請求修好，兩個 session 的還原仍會留下錯值。** 基準及待審版各跑原生 `/model opus`，下一回合都用 Opus，共用設定都還原為 Sonnet。待審版的 `/model default` 也保住 Sonnet，成功列為 `Opus 5.5 (default)`。兩個 session 都正常完成的交錯見上文。[還原設定](../plugins/telegram-http/channel-bot-control.ts#L557) |
| lanes 看得見上限選單，主格暫時無法辨認 | **修好。** 私有 tmux 的選單仍在，驅動器回 `unbound`、0 鍵。lanes 的同一路徑重新提示一次，回「認不出主對話那一格，沒按」。基準的驅動器在相同畫面會按等待並回 `ok`。[重送選項](../plugins/telegram-http/lanes.ts#L4014) · [訊息](../plugins/telegram-http/lanes.ts#L4064) |
| P3，一般狀態共用換模監看的登記快取 | **接受。** 缺 `procStart` 的新登記只寫到 `{` 時，基準報 `no_registration`，待審版若已做過控制讀取則一般狀態報 `idle`，當次控制讀取拒絕。[登記快取](../plugins/telegram-http/onsen-status.ts#L1253) |
| P3，共用 JSON 寫入器與 umask | **接受。** 在 `umask 077` 下重寫原為 `0644` 的檔案，基準留下 `0600`，待審版留下 `0644`。[模式保留](../plugins/telegram-http/atomic-json.ts#L24) |
| CLI 寫入共用預設後，負責還原的行程被 SIGKILL | **接受。** 原生 CLI 寫入 `opus` 後，在讀取成功結果前終止控制行程，共用設定仍是 `opus`。[還原時機](../plugins/telegram-http/model-control.ts#L146) |

**網頁入口的切點仍待定。** 同一個本機 pull 佇列先存一筆 TG 和一筆 Onsen 網頁的 `/model haiku`，兩者皆早於啟動 1 小時。排隊後操作員在主格選了 Sonnet。啟動後沒有新增指令，TG 舊件請重送，網頁舊件卻讓主格從 Sonnet 換回 Haiku，回通知及 ✅，兩件 ACK 至 2。目前明訂的切點適用於 TG。網頁舊件的處置列入負責人決策。[網頁來源標記](../plugins/telegram-http/server.ts#L4846) · [切點條件](../plugins/telegram-http/server.ts#L597)

## 在這個環境跑過的

在 `txmonster01-trx40-btoffice`（Linux、Bun 1.4.2、tmux 3.6）對兩個 checkout 遞迴列舉 `plugins/telegram-http` 內 Git 追蹤的 test、spec 檔，含子套件，每檔獨立行程執行一次 `bun test ./<檔名>`。依賴從本機快取安裝，各檔使用自己的 HOME 和暫存區，HTTP 僅通往 127.0.0.1。系統層攔截禁用檔名，tmux socket 與測試寫死的暫存前綴映到 repo 內。

| 版本與範圍 | 執行檔數 | 退出 0 的檔數 | 案例通過 | 失敗（含 setup） | skip | expect 次數 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `1310d50` 全套 | 253 | 234 | 1,969 | 58 | 11 | 16,977 |
| `51e047d` 全套 | 257 | 238 | 1,995 | 58 | 11 | 17,171 |
| `51e047d` 中的共同檔 | 253 | 234 | 1,969 | 58 | 11 | 16,987 |
| `51e047d` 新增檔 | 4 | 4 | 26 | 0 | 0 | 184 |

共同 253 檔逐檔比對退出碼、通過、失敗、skip 及失敗案例名稱，差異為 0。共同檔增加的 10 次斷言分別來自 `lanes-g16` 的 7 次，以及 `wo197-final` 遍歷程式檔的 3 次。新增四檔分別通過主格綁定 4 例、daemon 收件 4 例、換模控制 10 例、transcript 8 例。上次曾遇到計時或清理失敗的 `lanes-m3-obligations` 及 `onsen-take-daemon`，本輪兩版各為 55/55 和 40/40。[lanes 斷言](../plugins/telegram-http/lanes-g16.test.ts#L145) · [逐檔斷言](../plugins/telegram-http/wo197-final.test.ts#L137)

共同的 58 敗中，56 個直接停在受限夾具，另 2 個有斷言結果。Actions 的重開案例兩版均應有 4 份提示卻讀到 6 份，前例已產生副本便在建立夾具時中斷。只濾掉兩個需該夾具的案例，兩版各 **10 通過、0 敗、116 次斷言**。Observation 的心跳案例兩版都預期 1 次、讀到 2 次，其測試與實作在兩版相同。[提示副本](../plugins/telegram-http/onsen-actions-daemon.test.ts#L472) · [心跳斷言](../plugins/telegram-http/onsen-observation.test.ts#L95)

**另外執行的複驗**

- 上次的 transcript、畫面、登記、rename 交錯、主格及 lanes 驅動器重現，在 5 個審查測試檔共 **14 例、55 次斷言**通過。另跑 take 失敗與恢復，**1 例、13 次斷言**通過，斷言核對了上述兩個取消結果。
- 原生 2.1.322 完成 **11 組、25 個模型 API 回合請求**，涵蓋兩種舊 pull、兩版 session scope、default、同 session resume、真實 MCP 收件、單空格草稿、雙原生格同步、兩個還原交錯及已接受的 SIGKILL。各次原生請求均送往同機的模型 API 替身。
- 用兩個實際 daemon 對兩版各交付 `/help`、普通文字及重複件，各交付 2 筆、去重 1 筆、ACK 至 3，普通文字各進 MCP 1 次，help 回覆各 1 則且內容相同。對忙碌主格送新指令時，200 前收到一則「正在換成 opus，正在等這個回合結束」，當時 0 鍵，恢復空框後只送一次，第二則為 ✅。

## 在這個環境跑不了的

- 兩版各有 **56 個失敗**是系統攔下建立禁用夾具的要求，分布為 `auth.json` 38、`mesh-credential` 12、`.env` 3、`.secrets` 下的檔案 2、`*.credential` 1。Bun 將失敗的 `beforeAll` 記為 1 敗，該組後續案例沒有執行。這包括候選版加在 bridge 全檔內的收件名稱案例。另用同一 bridge 的 gate、Poller、兩個 daemon 與私有 tmux 跑過收件原文和名稱更換。[bridge 全檔的 setup](../plugins/telegram-http/telegram-bridge/telegram-bridge.test.ts#L34) · [該案例](../plugins/telegram-http/telegram-bridge/telegram-bridge.test.ts#L216)
- 兩版各 **11 個原生 skip**。2 個需要 Genesis 時鐘 shim，1 個限定 macOS 的 launchd／lsof，8 個需要外部標註畫面、regions、JCS、錄製例外或 Python 驗證器。[macOS 案例](../plugins/telegram-http/lanes-golive-proc.test.ts#L16) · [畫面資料](../plugins/telegram-http/screen-status.test.ts#L103) · [驗證器](../plugins/telegram-http/screen-status-observation.test.ts#L276)
- 這台可跑原生 2.1.322，2.1.332 只有 repo 畫面夾具。依指定範圍，實際 Telegram 交付、測試台、正式機的 tmux 設定及上述交錯的線上發生頻率皆未驗證。

## 要負責人定的問題

1. bridge 已終止投遞、TG 訊息 ID 為空時，由哪一端負責在服務恢復後補送？同一決定也要涵蓋 take 成員首則通知尚未寫入、Item 即將取消的情形。
2. 「啟動前請重送」是否也適用於 Onsen 網頁排進同一佇列的換模命令？目前相同時間的 TG 舊件與網頁舊件已有不同實測結果。

不能出版
