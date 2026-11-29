# 1.59.18 換模型最小版第四輪複審

審查 `origin/chiron/model-switch-min` 的 `af7b443`。`804ec31..af7b443` 只有一個提交，執行程式只改到 `connectorCommand` 的回覆與 Item 結案。**首則拒收後重領的兩條舊路徑都已消失。第一項要求的 Opus 終值仍取決於送件時點，按 r3 在第一筆處理完即交付第二筆的時序，最後是 Haiku。** 兩個案例都以真正的 connector、共用發送器及 repo 的 Onsen Item 服務替身重跑。

## ① 首則被拒的 Haiku，接著送 Opus

同一個原生 Claude Code 2.1.322 主對話起始是 Sonnet。主格 `%0` 持有唯一的 MCP 通知串流，tmux 焦點放在記錄輸入的旁格 `%1`。兩筆 TG Item 的 `sent_at` 都在 connector 啟動後。只拒絕第一筆「正在換成 haiku」一次，回 HTTP 403，之後 Onsen 正常收件。用兩個時間點送出第二筆，比對 Item 結案、原生換模成功列、下一回合實際使用的模型和工作區 `.cc-agent.json` 的 `model_override`。

| 送出第二筆 Opus 的時間點 | connector 與原生 TUI 的結果 | 五分鐘後的主對話與 `model_override` |
| --- | --- | --- |
| Haiku 的結果已到，原生下一回合已用 Haiku | Onsen 收到 Haiku 成功結果，接著收到 Opus 的通知與成功結果。JSONL 中 Haiku、Opus 各執行一次。 | 實等 300.263 秒。模型 API 依序為 Sonnet、Haiku、Opus、Opus，登記在等待前後都是 `claude-opus-5-5`。 |
| 照 r3 的送件時點，Haiku 的第一次 claim 已結案就送 Opus | 第一筆在 201 毫秒時已回 `completed`，當時 Onsen 收 0 則、JSONL 有 0 筆換模成功。第二筆收到「正在換成 opus」與「沒送：已有切換進行中（/model haiku）」，接著第一筆的 Haiku 成功結果才到。 | 實等 300.261 秒。模型 API 與登記都是 `claude-haiku-5-5`。Haiku 執行一次，Opus 執行零次。 |

兩組都用實際掛鐘等待，各筆 Item 都只領一次、只回報一次 `completed`，`failures` 為 0、`not_before` 為空。旁格在兩組均收到 0 bytes。r3 的舊 Haiku 在退避後重領、蓋過已成功 Opus 的路徑已修好。第二列說明了 `completed` 與原生成功回覆之間的時間差。

已領取的 Item 首則遇 403 後，這個版本仍會啟動 `mainModel.request`。換模在背景執行，handler 可以先回報 Item 完成。此時下一筆若遇到 Haiku 仍持有切換鎖，會收到忙碌拒絕，也在第一次處理結案。這次提交沿用主格驗證與既有的忙碌拒絕。第二列中，送進主格的唯一模型參數是第一筆要求的 Haiku。[首則被拒後的處理](../plugins/telegram-http/server.ts#L606) · [結案時點](../plugins/telegram-http/server.ts#L632) · [背景切換與忙碌拒絕](../plugins/telegram-http/channel-bot-control.ts#L1419)

## ② 首則持續寫不進 Onsen

**修好。** 重跑 r3 的兩種故障。各自只新增一筆 `/model haiku`，讓首則與結果都遭遇同一故障。原 Item 在第一次 claim 即達 `completed`，沒有 `error`、`parked` 或 `gave_up`。將 Item 服務時鐘推過一小時，恢復後同文字的新件各收到 2 則，原件的 claim 次數仍然是 1。

| 本機故障 | 對原 Item 的查詢或寫入 | Onsen 接受的回覆 | 領取次數 |
| --- | --- | ---: | ---: |
| `POST /v1/messages` 都回 403 | 首則、結果各嘗試 1 次 | 0 | 1 |
| 查會話的 GET 都回 503 | 首則、結果各查詢 1 次，訊息 POST 共 0 次 | 0 | 1 |
| 補測 `POST /v1/messages` 都回 503 | 首則、結果各依共用發送器嘗試 3 次，各自的訊息鍵在重試間相同 | 0 | 1 |

再用原生 TUI 重跑兩次 403。Onsen 接受 0 則，主格只執行一次 Haiku，下一回合確實用 `claude-haiku-5-5`。服務恢復後，新 Opus 的通知和結果都到達，原 Haiku 仍只有一次 claim，旁格實收 0 bytes。兩則都遭明確拒收的 0 回覆符合本輪裁決。[發送器的既有規則](../plugins/telegram-http/onsen-connector.ts#L172) · [Item 的回報](../plugins/telegram-http/server.ts#L632)

## 在這個環境跑過的

`txmonster01-trx40-btoffice`，Linux、Bun 1.4.2、tmux 3.6。對 `1310d50` 與 `af7b443` 分別離線安裝依賴，遞迴列舉 Git 追蹤的 Bun test、spec 檔，每檔用獨立行程和暫存目錄執行 `bun test ./<檔名>`。HTTP 只用 `127.0.0.1`，模型 API 也在本機。

| 套件 | 版本 | 檔數 | 退出 0 的檔 | 通過 | 失敗（含 setup） | skip | expect 次數 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `telegram-http` | `1310d50` | 253 | 233 | 1,968 | 59 | 11 | 16,973 |
| `telegram-http` | `af7b443` | 257 | 238 | 2,002 | 58 | 11 | 17,242 |
| `discord-http` | `1310d50` | 5 | 5 | 37 | 0 | 0 | 99 |
| `discord-http` | `af7b443` | 5 | 5 | 37 | 0 | 0 | 99 |

Telegram 共同的 253 檔逐一比對，候選版新增的失敗案例為 0。基準首跑的 `lanes-topics-lifecycle` 有 1 例等待關閉逾時，該檔單獨重跑後兩版各 7/7。`onsen-take-daemon` 由 40/40 增至 43/43。相對基準新增的 4 檔共 30/30。兩版共同的兩個斷言失敗中，`onsen-actions-daemon` 預期 4 筆卻看到 6 筆，排除先前被禁用檔名擋住的兩例後，兩版各為 10/10。`onsen-observation` 的心跳預期 1 筆、實得 2 筆，兩版單獨重跑均為 9 過、1 敗。表內保留首跑數字。[Item 測試](../plugins/telegram-http/onsen-take-daemon.test.ts#L163) · [心跳測試](../plugins/telegram-http/onsen-observation.test.ts#L91)

三個故障注入案例共 3 過、0 敗、52 次斷言。原生測試把主格的 JSONL、下一回合的模型 API 請求及磁碟上的登記值逐一比對。所有測試與其子行程都受 socket 隔離，每次啟動真正的 tmux 都必須帶 `-S` 及該件私有短路徑。執行層核對了 1,170 次 tmux 啟動，全部使用該件的 `-S` socket，預設或越界 socket 的啟動為 0 次。

## 在這個環境跑不了的

- 兩版各有 56 個失敗是建立禁用夾具時被攔下，含 `auth.json` 38、`mesh-credential` 12、`.env` 3、`.secrets` 下的檔案 2、`*.credential` 1。失敗發生在 `beforeAll` 的測試組未進入案例本體。
- 兩版各有 11 個原生 skip。2 個需要 Genesis 時鐘 shim，1 個限 macOS 的 launchd／lsof，8 個依賴外部畫面標註、regions、JCS、錄製資料或 Python 驗證器。原生驗證使用本機的 2.1.322，2.1.332 僅有畫面夾具。範圍限於本機，正式機、測試台及實際 Telegram 的交付皆未驗證。

## 要負責人定的問題

前一個 Item 已回 `completed`、Haiku 的原生切換仍在進行時，較晚的 Opus 可否依既有規則回「已有切換進行中」並結案？若以原生成功回覆作為送下一筆的時點，第一項通過。依題目要求的 Opus 終值，照 r3 的 Item 結案時點送出仍未通過。

不能出版
