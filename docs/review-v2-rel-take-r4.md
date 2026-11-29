| 嚴重度 | 檔案與行 | 一句話 |
|---|---|---|
| 要改才能切第一隻正式成員 | [漫遊切換時間](../plugins/telegram-http/roamer-items.ts#L43)、[按建立時間選對話](../plugins/telegram-http/roamer-items.ts#L80)、[registry 時間欄位](../plugins/telegram-http/onsen-status.ts#L935) | 漫遊連接器重開期間，同一 PID 已從 A 換到 B，B 再更新一次忙閒狀態，原本在 B 期間建立的同行 Call 卻交給接回來的 A，Core 也記 A 已收。 |
| 可以之後 | [模式頁判讀](../plugins/telegram-http/onsen-take.ts#L38)、[配對發送](../plugins/telegram-http/server.ts#L2207) | 故障注入的 HTTP 200 帶空清單和無效時間游標，兩支真程序把它當成已確認，Core 實際為 pull 時仍送出 1 通同行呼叫。這組未見錯投或資料遺失。 |
| 可以之後 | [讀舊回執](../plugins/telegram-http/onsen-client.ts#L824)、[漫遊啟動](../plugins/telegram-http/server.ts#L465) | 結果檔不可讀或舊 Telegram offset 遇到缺 bot token，程序仍在逐件告警前退出，兩份本機資料均保留。 |
| 可以之後 | [漫遊重查時核對串流](../plugins/telegram-http/roamer-items.ts#L121)、[等待狀態改變](../plugins/telegram-http/onsen-claims.ts#L347) | 查 Call 遇 503 後原串流斷線，同一閒置 UUID 接回仍等在 `waiting/not_taken`，一次忙轉閒後收到。 |

審查連接器 `dbd8fd1`，基準 `0b8fd94`。**不能切。** 本輪確認了一件交進錯對話的情況。另有兩項放行證據仍缺，分別是發起者在切換後讀回已失敗的排程，以及已撤回的同行 Call 不再交付。txmonster 可讀的 Fleet Core clone 沒有 `2e40c13`。下文凡寫「舊 Core 對照」，均指本輪另起的 `88f54b1`（0.42.4），使用合成身分、本機 HTTP 與拋棄式 PostgreSQL。指定的 0.42.5 配對實跑為 0 組。

## 哪一段對話收到了 Call

漫遊規格以 Item 建立時的目標 UUID 決定收件者。讓一個真正開著 MCP 串流的測試 TUI 登記為 A，等連接器把 A 寫進選擇紀錄，停止連接器。原 PID 在同一工作區換為 UUID B，Core 在這之後建立一件同行 Call。B 再經歷一次忙轉閒，然後重開連接器，接回 B，也讓舊 UUID A 由另一個 PID 接回。兩邊各自記錄通知，各自有逐字稿。[漫遊規格](../wo213/C6-spec.md#L28)

| 唯一改變 | A 收到 | B 收到 | Core 記錄的接收者 |
|---|---:|---:|---|
| B 在 Item 建立後更新忙閒 | 1 | 0 | A，`created → claimed → in_session` |
| B 換 UUID 後維持原忙閒紀錄 | 0 | 1 | B，`created → claimed → in_session` |

舊 Core HTTP 對照中，B 換 UUID 後 224 ms 建立 Item，候選版卻把 B 的生效時間記在換 UUID 後 683 ms。它首次看見同 PID 的新 UUID 時，用 registry 的 `statusUpdatedAt` 推算切換時間，再從本機歷史選出 Item 建立時的對話。這個欄位在 B 忙轉閒時也會被改寫。A 收到後，實際用 A 的逐字稿確認收件，Item 的 `claim.session_id` 正是 A 的公開漫遊編號。連接器從未向 B 發過該通知。用本機 Items 替身各跑同時序的訊息，候選及基準也均為 1/0，對照均為 0/1。這條路在 r3 基準已存在，重現條件是漫遊模式。對 chiron 的一般車道主線，另有下方的 PID／串流驗證。[記錄選擇與歷史查詢](../plugins/telegram-http/onsen-claims.ts#L175)

## r3 首表逐項複判

| r3 項目 | 本輪重現與判定 |
|---|---|
| 1　走拉已回報的排程失敗，乾淨切換後變完成 | **指定 Core 待驗。** marketplace 真分身執行失敗回執，停兩支舊程序，待送 0、pending 0、`last_seq=acked_seq=1`。發起者在舊 Core 切前讀 `failed`，切後讀 `completed/null`，此時新版程序還沒起。另跑舊 ACK 已提交但回應遺失、FIFO 先送、ACK 先送三種時序，在舊 Core 都能重現。要在 0.42.5 讀回同一通的 `failed`，才能判契約 99（一）修好。 |
| 2　停舊版至切 Core 間，同行送出又撤回 | **指定 Core 待驗。** 在舊 Core，發起者切前讀到 `cancelled`，切後讀 `queued`，候選版交付前查到 `accepted`，分身實收 1 次。只改為切後撤回，就保留 `created → withdrawn`、交付 0 次。候選版對 Core 明確回覆的撤回會攔住。仍需 0.42.5 的發起者 GET 及 Item 事件判定切前那一件。 |
| 3　首次模式探測回 400、404、一般 409 放行舊 FIFO | **連接器修好這三個重現。** 另加 503 對照。讓 agent-inbox 先起，Core 走領，僅替換第一次帶 connector 的 GET。兩支候選程序在四組各寫 1 行模式警告，探測後 POST 與 PUT 都是 0，沒有舊 ACK。每組原回執 301 bytes 原樣保留在 FIFO 開頭，新狀態追加後待送 523 bytes，FIFO 游標 0，inbox 的 `acked_seq/last_seq` 維持 0/1。另測無效游標見首表第二列。 |
| 4　照舊手冊換回 marketplace 清成功／失敗回報 | **依（三）由 Chiron 逐筆處理。** 在 ACK 回應遺失、FIFO 先送、ACK 先送三種時序，各留一筆成功或失敗回報。六組都送進候選版首次檢查，出現 FIFO 與欠 ACK 的警告，待送和 inbox 檔保持原值。走拉時由舊版先做完的三份成功回執，在舊 Core 切後均可讀到原文。失敗的三份另列第 1 項。 |
| 5　換舊副本誤交已撤回的舊 GET | **依（三）由 Chiron 逐筆處理。** 保存有 Call ID 的舊信封、及舊 GET 時缺 ID 而 Core 其後補建並撤回的信封。候選保留兩份原件，均警告序號及欠 ACK，路由、take、ACK 各 0 次。原手冊要求的切後交回 marketplace 已取消。[現行切換步驟](../wo213/take-cutover.md#L4) |
| 6　模式 503、結果檔不可讀、漫遊缺 token 時看不到逐件警告 | **模式告警修好，兩個啟動問題仍在。** 實等兩次相隔 60 秒的 503，每次都有模式 `[warn]`，尚未列舊 Call。模式恢復後用同一份資料重開，立即有 1 行 Call 113 的警告，take 0 次。結果檔注入 `EACCES` 時有錯誤紀錄、退出碼 0。上一版留下的 Telegram `pollOffset=42` 遇缺 bot token 時退出碼 1、探測 0 次、offset 仍為 42。兩個退出情境的逐件告警均為 0。 |
| 7　漫遊同 UUID 斷線又閒置接回 | **仍可重現，列可以之後。** 在舊 Core 對照，第 49 秒為 `waiting/not_taken`，失敗 1 次、通知 0 次。原對話忙轉閒後第 2 次 GET 成功，只有原 UUID 收到 1 次。這與首表第一列的跨 UUID 錯投有不同的事件紀錄。 |

## r3 承接的案例

下表列出 r2 的 14 項。r2 首表的舊排程、按號回同行、已存錯 ID、分身／漫遊 503、缺 ID 撤回和 403 中斷，分別列在 1、2、3、表後的續租對照、7、10。表內涉及 Core 的數字均為舊 Core 對照。程序、本機磁碟及 MCP 工具結果來自本輪實跑。

| 原列次 | 在候選連接器重跑的結果 |
|---:|---|
| 1 | 有待送成功回執時，舊版在 pull 完成的三種 ACK 時序皆可讀回原文。另留一份有效舊排程，配對 inbox 開啟、關閉舊輪詢各測一次，首次檢查均攔住，0 次交付。切後仍有在途依（三）處理。 |
| 2 | 失敗回執在 pull 的 3 次結果 PUT 均為 200，切後的失敗終態列 r3 第 1 項待驗。另測同行答案帶 `refs.call` 或只帶舊 `reply_to_id`，候選保留舊 GET，舊版在 pull 處理後兩份答案都可讀。 |
| 3 | 同 run 存在較新的同行 Call。舊回執缺 ID、缺來源 claim 時寫入 0 次。有歷史 claim 的兩組，正確來源只寫排程 A，無關來源寫入 0 次。`0c2830c` 已經錯存 B 的資料，帶原標記啟動候選配對程序，警告 1 行，結果 PUT、take 均為 0，舊檔逐位元相同。lab-relay 依既定人工處理。 |
| 4 | 分身手上為 run 764 卻填 765，工具回錯、兩通都無結果。省略編號時，手上 0、1、2 通排程分別回錯、只寫 764、回錯。歸屬檢查仍有效。[工具斷言](../plugins/telegram-http/onsen-c5-lanes.test.ts#L243) |
| 5 | 退回上一個 v2 仍為 take。同行及排程待送結果各 PUT 1 次、HTTP 200，均由原 Call 讀回。 |
| 6 | 退回上一個 v2，Item 結案 200、自建提醒 201，待送 0。 |
| 7 | 舊 GET 有／無 ID 的撤回件均保留原檔，0 次交付。乾淨停機後才送出又撤回是另一條路，見 r3 第 2 項。 |
| 8 | 捷徑走 `0b8fd94 → dbd8fd1 → 0b8fd94`，每次兩支新程序，全程 take，最後由上一個 v2 送出已存回執。啟動器往返每次 9 個 hook 都指向當次副本，有逐字稿時沿用原 UUID。舊 Core 預設緊急反切回 403。 |
| 9 | 主線在 Call 的 503 退避期間斷線，第 47 秒清租回 waiting，第 51 秒仍為 `waiting/cut`、0 次失敗。另在舊租逾期約 9.6 秒、清租前重連，交付 0 次，清租後新 claim 交付 1 次。 |
| 10 | 403 第一次寫錯誤紀錄即 SIGKILL，重開合計 3 次 PUT、2 行錯誤、待送 152 bytes。404 在歸檔後中斷則全程 1 次 PUT、1 行錯誤、1 筆歸檔、待送 0。依原決定接受。 |
| 11 | 只有另一個 PID 的串流時，主線登記前後的 `active_sessions/main_stream` 都是 `1/false`。主線自己的串流接回才為 `2/true`。全套另有忙碌主線的時序失敗，見下表。 |
| 12 | 沒有排程回執時，結果 PUT 0 次，完成事件記「沒有回執（run 682）」。重開後其他 UUID 無法補，原 UUID 晚補的真回執成為首筆結果。跨 claim 已有真結果時空回執沒有覆寫。 |
| 13 | 同行與排程各一組跨 claim。結果 PUT 依序為 503、503、200。200 前仍 `claimed`、0 筆完成，200 後才結案，原文可讀。 |
| 14 | 主線連線時連續 6 次查 Call 得 503。清租仍是原 claim，0 次失敗。約第 75 秒恢復，原 claim 交付 1 次。 |

分身和漫遊另各跑短、長兩種 503。短暫故障兩組約 1 秒便第 2 次 GET 成功。持續 49 秒時，兩組在第 47 秒掃租都還有約 43 秒，第 61 秒第 7 次 GET 成功，各沿用原 claim 交付 1 次。退避中由另一筆有效完成結案的兩組，均再查 1 次、交付 0 次。漫遊 A 與 B 都在線，退避期間單純把選擇從 A 換到 B，仍只交原 A 一次。這些重現沒有出現永久 `claimed`。

## 模式未確認時的發送

在初次的 400、404、一般 409、503 之外，用兩支候選程序從配對 inbox 的 `/lanes/send` 主動發同行呼叫。正常模式頁與 503 交替時，同一組程序先後四次發送。未確認、已確認、運行中再遇 503、重新確認，各階段實際的 Core `POST /send` 次數為 **0、1、0、1**，工具回報依序為失敗、成功、失敗、成功。已存的 take 標記搭配缺少游標的 200、非本連接器的 409、斷線的冷啟動，亦由逐檔全套覆蓋。[重開後模式與待送測試](../plugins/telegram-http/onsen-take.test.ts#L1096)

另將每次帶 connector 的列表回應換為 `{"items":[],"changed_after":"not-a-timestamp"}`，實際的成員模式 GET 仍回 `pull`，其他端點照常。候選的 health 回 `take_ready=true`，配對 inbox 的 `/lanes/send` 成功，舊 Core 收到 1 次 `/send`。`isTakePage` 只要求非空字串，而 Core 的列表游標是 RFC 3339 時間。這是對不完整回應的故障注入，現場發生率不確定。本例沒有丟回執、改終態或交錯對話。[列表與啟動判斷](../plugins/telegram-http/onsen-take.ts#L38)

## 在這個環境跑過的

在 `txmonster01-trx40-btoffice` 用 Bun 1.4.2，按兩個 Git 樹各自列舉，Telegram 258 檔、Discord 5 檔。每檔另起一次 `bun --no-env-file --no-install test`。表內為**通過／失敗／跳過**。最後一列以整檔複驗取代同檔首跑。

| 逐檔全套 | 每版檔數 | 基準 `0b8fd94` | 候選 `dbd8fd1` |
|---|---:|---:|---:|
| Telegram 原檔首跑，含子目錄 | 258 | 2,278／64／11 | 2,283／64／11 |
| Discord 原檔首跑 | 5 | 37／0／0 | 37／0／0 |
| **全 repo 原檔首跑** | **263** | **2,315／64／11** | **2,320／64／11** |
| Telegram 以隔離環境重跑整檔 | 20 | 184／2／0 | 184／2／0 |
| 走領 daemon 原檔獨立再跑整檔 | 1 | 138／1／0 | 141／0／0 |
| **全 repo 採上述 21 檔複驗** | **263** | **2,448／3／11** | **2,454／2／11** |

- **候選新增失敗 0。** 原檔首跑兩版的 21 個非零檔及失敗案例名稱相同。候選多 5 個案例，來自 `onsen-reply-ref-daemon` 多 1、`onsen-take` 多 2、`onsen-take-daemon` 多 2。
- **兩個隔離後仍共同失敗的斷言。** 20 檔用合成身分、中性 fixture 檔名及 repo 內暫存目錄重跑，保留原斷言。observation 在 200 ms 內預期 1 次 PUT，實得 2 次。PID 測試以 macOS 的行程啟動字串比對 Linux PID。另用 Linux 啟動 ticks 重跑 PID 整檔，兩版各 2/2。[Observation 斷言](../plugins/telegram-http/onsen-observation.test.ts#L95)、[PID fixture](../plugins/telegram-http/onsen-step3-daemon.test.ts#L87)
- **主線晚開通知串流。** 另一 PID 已開串流時，等主線的 `main_stream=true` 逾時。原檔首跑兩版皆失敗，獨立整檔候選通過、基準失敗。各再單跑有／無其他 PID 的三種情形，兩版都 2/3，失敗的是同一條等待。確切成因不確定。[等待的位置](../plugins/telegram-http/onsen-take-daemon.test.ts#L204)
- 另外完成 **73 組定向重現與對照**。60 組經本機 Core 0.42.4 HTTP 與 PostgreSQL 17.11，11 組使用候選連接器的本機程序、啟動器或 HTTP 替身，另 2 組在基準重跑漫遊身分的正反對照。當案例斷言的就是錯投或舊 Core 的終態改寫，重現成功也計入這 73 組。兩個 Git 版本的出版標記各通過 379/379。測後查詢，本輪前綴 `codex_call_1535_` 的資料庫剩 0 個。

## 在這個環境跑不了的

- **`dbd8fd1 + 2e40c13` 的真 Core 配對，0 組。** 本機 Fleet Core 開發 clone 及 runner clones 都無法解析指定提交及遠端追蹤分支。此環境的來源不能啟動該版，外網不在本次允許範圍。契約 99（一）的三個終態，以及模式切換、Item 投影與晚到回報後發起者能否持續讀回它們，均未在指定版驗證。兩個歷史阻擋項目都可在 0.42.4 重現，0.42.5 是否修好仍不確定。
- 各版明示跳過 11 例。macOS 的 launchd／lsof 1 例、實驗室時鐘 shim 2 例、外部狀態驗證器 1 例、標註畫面及 regions／JCS 資料 7 例。舊 Core HTTP 對照使用離線可用的 FastAPI 0.162.0、Uvicorn 0.54.0，原釘選的 FastAPI 0.162.4 不在快取。
- 正式機、共用測試台、線上 Telegram 和真人 Claude TUI 均未使用。現場服務管理器能否報出上述兩種早退，以及 chiron、lab-relay 的磁碟內容，未在本輪驗證。

## 要負責人定的問題

1. 哪一份本機 clone 或 Git bundle 可提供 Fleet Core `2e40c13`？要用它驗收既有 `failed`、`cancelled` 與帶結果的 `completed`，以及撤回件的實際交付次數，才有切 chiron 的伺服器證據。
2. 漫遊程序重新連線時，若 registry 只剩最後一次忙閒時間，應以哪一筆可追溯的資料決定 A、B 的切換界線？在界線未能證實時，位置不明的 Item 是否留在 waiting 等確認？若 chiron 的放行僅限一般車道，請明定漫遊成員另行驗收的範圍。
3. 由誰接收「程序退出、沒有逐件告警」的通知？有逐件警告時仍依（三）由 Chiron 處置，正常退回仍指向上一個 v2。

不能切
