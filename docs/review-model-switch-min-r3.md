# 1.59.18 換模型最小版第三輪複審

審查 `origin/chiron/model-switch-min` 的 `804ec31`，自 r2 的 `51e047d` 起共 6 個 commit。**1.59.18 暫緩出版。** 同步輸入與啟動切點通過 r2 重現。第一則回覆被拒的 Item 已能重領，但同一主對話有兩個換模要求時，較早的 Item 可以蓋過已完成的新要求。另有一條在 Onsen 收下任何回覆之前就終止重領的路徑。

## r2 三項逐項判定

| 項目 | 判定 | 在 `804ec31` 重跑的結果 |
| --- | --- | --- |
| tmux 同步輸入 | **修好** | 同視窗兩個原生 Claude Code 2.1.322，各有自己的 PID、session、JSONL，只有主格 `%0` 持有 MCP 通知串流，焦點在旁格 `%1`。視窗開同步後交付 TG `/model opus`，HTTP 200 前 Onsen 收到唯一一則「這一格開著同步輸入，沒送」。兩份 JSONL 的換模成功列都維持 0。關同步後逐格送下一回合，兩格前後共 4 筆模型 API 請求全為 `claude-sonnet-5-5`。另以記錄原始輸入的雙格 TUI 重跑，同步關閉的對照實收主格 14 bytes、旁格 0。開啟時兩格各 0 bytes。[讀取目標格的選項](../plugins/telegram-http/pane-look.ts#L72) · [tmux 在送鍵前再查一次](../plugins/telegram-http/pane-look.ts#L90) |
| 共用回覆與首則拒收後重領 | **r2 原例修好，仍有 0 回覆終態** | 普通 pull 的無參數 `/model` 分別在未設 tmux，以及有負責人但選單 Action 被拒的環境重跑。各自首次文字寫入遇 403，交付回 500，Onsen 收 0 則。恢復後同一筆回 200、收 1 則，再交一次為 `duplicate`。兩組也各經真正的 inbox daemon 交一筆，拒收時 ACK 都停在 0，恢復後各收 1 則、ACK 至 1。take 另重跑查會話一次 503、首則寫入一次 403，各自回報 `error` 並釋出 claim。退避到期後原 Item 都再領成功，收到通知及結果各 1 則，回報 `completed`。[共用回覆與錯誤傳回](../plugins/telegram-http/server.ts#L503) · [共用發送器的拒收及重試](../plugins/telegram-http/onsen-connector.ts#L172) · [Item 結案](../plugins/telegram-http/server.ts#L613) |
| TG 與 Onsen 網頁的啟動切點 | **修好** | 同一 pull 佇列先排入一筆 TG、一筆網頁 `/model haiku`，兩筆都早於啟動一小時。操作員排隊後在主格切成 Sonnet，再啟動 connector。兩筆各收到一則「這則是換版或重開前送的，沒做；要的話再送一次」，ACK 至 2，兩格新增輸入均為 0 bytes，主格仍是 Sonnet。兩來源各補一筆缺 `sent_at` 的指令也各回一則、0 鍵。接著交付新 TG Opus、新網頁 Haiku，主格按序各執行一次，旁格 0 鍵，6 筆 ACK 至 6。[行程啟動時間](../plugins/telegram-http/server.ts#L160) · [兩來源共用的切點](../plugins/telegram-http/server.ts#L599) · [舊件回覆](../plugins/telegram-http/server.ts#L617) |

## 影響出版的兩條路徑

### 1. 較早的 Haiku 重領後，蓋過已完成的 Opus

同一個常駐 connector、同一個原生 2.1.322 主對話、1 條 MCP 通知串流。Joey 的兩筆 TG 指令都有不同的訊息 ID，`sent_at` 都在啟動後。只讓本機 Onsen 對第一筆 Haiku 通知回一次 403，此後每筆寫入都可接受。

| 順序 | 交付及回覆 | 主對話的證據 |
| --- | --- | --- |
| 1 | 先送 A `/model haiku`。首則寫入被拒，Item 回到 `waiting/error`。 | 0 則已收回覆、0 筆換模成功。起始模型 API 請求為 `claude-sonnet-5-5`。 |
| 2 | A 退避期間再送 B `/model opus`。Onsen 收到「正在換成 opus」及成功結果，B 完成。 | 下一回合的 API 請求為 `claude-opus-5-5`。 |
| 3 | 沒有第三筆 `/model`。A 到期重領，Onsen 收到「正在換成 haiku」及成功結果，A 完成。 | 再下一回合的 API 請求為 `claude-haiku-5-5`。 |

從送 A 到讀出最後一回合共 302.94 秒。五分鐘退避依實際掛鐘自然到期，測試過程維持同一個 connector 行程。主對話 JSONL 恰有 2 筆成功紀錄。重領時，connector 比對 A 的 `sent_at` 與常駐程式啟動時間。B 在同一主對話較晚送出且已完成，A 仍依原參數送鍵。Joey 最後一筆指令是 Opus，最後使用的模型是 Haiku。[重領後的時間檢查](../plugins/telegram-http/server.ts#L599) · [可執行的換模要求](../plugins/telegram-http/channel-bot-control.ts#L1422) · [送進主格](../plugins/telegram-http/model-control.ts#L184)

### 2. 四次領取都未寫入首則，恢復後原 Item 仍是 0 則

用實際 connector、repo 隨附的 Onsen Item 服務替身與本機 HTTP 回應重跑。對同一筆新的 `/model haiku`，每次領取時只拒絕它的首則 `POST /v1/messages`，回 403。共 4 次領取、4 次寫入、4 次 `error`。測試推進兩端的退避時鐘，由服務自行判定狀態。

| 領取 | Item 服務的結果 | 該指令在 Onsen 已收的回覆 |
| --- | --- | ---: |
| 第 1、2 次 | 各回 `waiting/error`，等待下一次退避到期 | 0 |
| 第 3 次 | `waiting/parked`。另一筆 `/model opus` 正常完成，服務釋出原 Item | 0 |
| 第 4 次 | 首則再遇一次 403，轉為 `cancelled/gave_up` | 0 |
| 服務恢復 | 另送相同文字的新 Item，Onsen 收 2 則。原 Item 保持 `cancelled` | 0 |

另跑一遍，把故障移到查詢會話的 GET。四次查詢各遇一次 503，原件連 `POST /v1/messages` 都沒有發出，仍走到 `cancelled/gave_up`。恢復後，相同文字的新件收到 2 則。兩組的 0 則都發生在 Onsen 接受第一則回覆之前。

共用發送器依既有規則對每個 403 結束該次寫入。connector 把每次首則拒收都回報成 Item 的 `error`，因此消耗一般工作失敗次數。第四次後，這筆指令已退出等候佇列。這個終態是本機 Item 服務的實測，正式 Onsen 採用的上限未查。[首則失敗的回報](../plugins/telegram-http/server.ts#L614) · [403 的處理](../plugins/telegram-http/onsen-connector.ts#L186) · [釋出與最後一次失敗](../plugins/telegram-http/test-fixtures/onsen-items.ts#L125)

## 在這個環境跑過的

`txmonster01-trx40-btoffice`，Linux、Bun 1.4.2、tmux 3.6。對基準與候選各建一個 checkout，離線安裝依賴，遞迴列出 Git 追蹤的 Bun test、spec 檔。每檔用獨立行程、HOME、暫存目錄執行 `bun test ./<檔名>`。HTTP 只用 `127.0.0.1`。下表保留逐檔首跑數字。

| 套件 | 版本 | 測試檔 | 退出 0 的檔 | 通過 | 失敗（含 setup） | skip | expect 次數 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `telegram-http` 含子套件 | `1310d50` | 253 | 234 | 1,969 | 58 | 11 | 16,980 |
| `telegram-http` 含子套件 | `804ec31` | 257 | 236 | 1,998 | 60 | 11 | 17,221 |
| `discord-http` | `1310d50` | 5 | 5 | 37 | 0 | 0 | 99 |
| `discord-http` | `804ec31` | 5 | 5 | 37 | 0 | 0 | 99 |

- Telegram 共同的 253 檔逐一比對。候選的 `onsen-take-daemon` 由 40/40 增至 41/41。新增四檔共 30/30，分別是主格綁定 5、指令 daemon 6、換模控制 11、transcript 8。`onsen-connector` 10/10，含選單 Action 與點選的 `onsen-connector-seg2-daemon` 也為 10/10。[主格送鍵測試](../plugins/telegram-http/main-pane-binding.test.ts#L101) · [首則拒收測試](../plugins/telegram-http/onsen-take-daemon.test.ts#L157) · [選單 Action](../plugins/telegram-http/onsen-connector-seg2-daemon.test.ts#L98)
- 候選首跑多出兩敗。`lanes-topics-model` 讀取剛建立的 argv 夾具時 JSON 尚未寫完，`wake-decide-daemon` 的交接 log 命中了排除條件。獨立重跑這兩檔，基準與候選各為 4/4、4/4。兩版共有的另兩個斷言失敗中，`onsen-actions-daemon` 預期 4 筆、拿到 6 筆，排除先前被擋的兩個憑證夾具測試後，兩版各 10/10、116 次斷言。`onsen-observation` 的心跳預期 1 筆、拿到 2 筆，獨立重跑兩版都為 9 過、1 敗。[argv 的讀取時點](../plugins/telegram-http/lanes-topics-model.test.ts#L62) · [心跳斷言](../plugins/telegram-http/onsen-observation.test.ts#L91)
- 在首則通知寫入時才打開同步，Onsen 收到先前的通知及同步拒絕，兩格仍各收 0 bytes。另測逐格覆寫同步選項，只有主格開時拒絕，只有旁格開時 `/model opus` 只送進主格 12 bytes。目標格的 `Down`、`Enter` 也由真 tmux 測過。[確認鍵與方向鍵](../plugins/telegram-http/main-pane-binding.test.ts#L110)
- 在有主格的 daemon 先讓首則遇 403，同件重交，再讓結果遇一次 503。合計 4 次寫入、2 則接受，首則及結果分別沿用自己的訊息鍵，主格只執行 1 次。另一筆在切換忙碌時獲得首則通知，第二則遭 403 一次，重交回 `duplicate`，該筆 0 鍵。兩來源的 Item 首次拒收後各重開一次 connector，重領都只收到 1 則重送提示。單次拒收、兩種跨次失敗上限及重開合計 4 例、86 次斷言。[首則與背景結果](../plugins/telegram-http/channel-bot-control.ts#L1422)
- r2 的 bridge 案例也用本機 Bot API 替身重跑。舊件在 Onsen 已收 1 則，bridge 投遞遇 403 並回報 `failed`。下一筆正常交付。這符合負責人已定的收件邊界。[讀取 bridge 的結果](../plugins/telegram-http/onsen-connector.ts#L213)

## 在這個環境跑不了的

- 兩版各有 56 個失敗來自禁用檔名。系統攔下測試建立 `auth.json` 38 次、`mesh-credential` 12 次、`.env` 3 次、`.secrets` 下的檔案 2 次、`*.credential` 1 次。`beforeAll` 失敗的測試組未進入案例本體。
- 兩版各有 11 個原生 skip。2 個需要 Genesis 時鐘 shim，1 個限 macOS 的 launchd／lsof，8 個需要外部標註畫面、regions、JCS、錄製例外或 Python 驗證器。原生 CLI 可跑 2.1.322，2.1.332 僅有畫面夾具。測試台、正式機及線上 Telegram 均在本輪範圍外。

## 要負責人定的問題

1. 同一主對話較新的換模已成功，較早的 Item 才重領時，是否應回一則「已被後來的要求取代」並結案？目前會切回較早的值。
2. 首則尚未寫進 Onsen 就耗完 Item 重試次數時，是否接受原件最終 0 則？若仍要求原件可重領，需要由哪一端保留補送責任？

不能出版
