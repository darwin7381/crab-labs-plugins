**出版結論：`5dac7ad` 不能出版。** 舊拉取的主線仍可能收不到通知，排程結果也可能在沒有成功 PUT 時消失。切換成員前，另須修正重啟後的重複交付與錯報完成。詳見文末「複審（5dac7ad）」。

| 嚴重度 | 檔案與行 | 發現 |
|---|---|---|
| 會影響正式環境 | [.mcp.json L4](../plugins/telegram-http/.mcp.json#L4)、[mcp-client.ts L26–32](../plugins/telegram-http/mcp-client.ts#L26) | TUI 比 daemon 早起時，第一次 `initialize` 就失敗，stdio 子程序退出也會中斷工具和通知，恢復取決於 TUI 重新啟動連線。 |
| 會影響正式環境 | [mcp-client.ts L48–52](../plugins/telegram-http/mcp-client.ts#L48) | 握手途中 `notifications/initialized` 的 POST 失敗會被吞掉，之後工具可用，通知串流卻一直沒開。 |
| 會影響正式環境 | [mcp-client.ts L26–32](../plugins/telegram-http/mcp-client.ts#L26)、[server.ts L5561–5589](../plugins/telegram-http/server.ts#L5561) | 原 session 被清掉或同埠換成另一份狀態後，GET 的 404 會耗盡重連次數，後續工具繼續使用失效的 ID。 |
| 要改才能出版 | [.mcp.json L4–6](../plugins/telegram-http/.mcp.json#L4)、[mcp-client.ts L11–13](../plugins/telegram-http/mcp-client.ts#L11) | manifest 靠子程序繼承 `TELEGRAM_HTTP_PORT`，Claude Code 開啟 MCP 環境變數白名單時，小程式啟動即退出。 |
| 之後再做 | [mcp-client.ts L44–51](../plugins/telegram-http/mcp-client.ts#L44)、[server.ts L4200–4203](../plugins/telegram-http/server.ts#L4200) | 工具 POST 已開始回 SSE、尚未回 JSON-RPC 結果就斷線時，呼叫端要等自己的逾時，才知道結果無法確認。 |
| 要改才能出版 | [tools/canaries.txt L27](../tools/canaries.txt#L27) | 出版用的 pre-push 檢查仍要求 Telegram manifest 有 `headersHelper`，候選版新增一項失敗。 |
| 只是觀察 | [README.md L157](../plugins/telegram-http/README.md#L157)、[ARCHITECTURE.md L101](../plugins/telegram-http/ARCHITECTURE.md#L101)、[server.ts L3930–3945](../plugins/telegram-http/server.ts#L3930) | 舊說明仍指向 HTTP，另外保留手動 HTTP 註冊時，未開 lanes 的 pull 成員可以從兩條串流各收到同一則。 |
| 要改才能切換成員 | [onsen-turn-transcript.ts L39–49](../plugins/telegram-http/onsen-turn-transcript.ts#L39)、[lanes-main.ts L268](../plugins/telegram-http/lanes-main.ts#L268) | 背景任務引用交付編號會把未完成的主線列綁到引用者的回合，分身引用車道事件標頭也會被當成真正的交付。 |
| 要改才能切換成員 | [onsen-turn-transcript.ts L35–37、55–62](../plugins/telegram-http/onsen-turn-transcript.ts#L35) | 同一 session 的分支紀錄交錯時，結束證據歸給檔案中最近的 user，可能把另一個 prompt 的工作報成完成。 |
| 要改才能切換成員 | [lanes-main.ts L275–279](../plugins/telegram-http/lanes-main.ts#L275)、[onsen-claims.ts L304–309](../plugins/telegram-http/onsen-claims.ts#L304) | 同一 prompt 較早的一列通過時間檢查，`finalStop` 會連較晚才交入的列一起標成已結束。 |
| 要改才能切換成員 | [onsen-turn-transcript.ts L32–46](../plugins/telegram-http/onsen-turn-transcript.ts#L32)、[onsen-status.ts L829–837](../plugins/telegram-http/onsen-status.ts#L829) | 回合中吸收的 `queued_command` 若是唯一一筆交付收據，重啟核對讀不到它，已做完的工作可能再交一次。 |
| 要改才能切換成員 | [lanes-main.ts L663](../plugins/telegram-http/lanes-main.ts#L663)、[L1567](../plugins/telegram-http/lanes-main.ts#L1567)、[onsen-items.ts L41](../plugins/telegram-http/onsen-items.ts#L41) | 多列交回主線時，一列得到 `not_taken` 後會失去主線串流標記，重領仍送往 inbox，三次都沒送到就被停放。 |
| 會影響正式環境 | [onsen-client.ts L1266–1277](../plugins/telegram-http/onsen-client.ts#L1266) | 舊拉取的直接 Call 結果若持續得到 403，會佔住共用 FIFO，排在後面的獨立事件無法送出。 |
| 要改才能出版 | [onsen-client.ts L1101–1105](../plugins/telegram-http/onsen-client.ts#L1101)、[L1575–1580](../plugins/telegram-http/onsen-client.ts#L1575) | 沒有 call ID 的排程把查詢回傳的空清單或破損 JSON 當成 404，甚至從未 PUT 就永久丟棄結果。 |
| 要改才能出版 | [onsen-client.ts L497–502](../plugins/telegram-http/onsen-client.ts#L497)、[L979–984](../plugins/telegram-http/onsen-client.ts#L979)、[L1245–1249](../plugins/telegram-http/onsen-client.ts#L1245) | `rejected.jsonl` 寫入失敗仍會把 404 結果從待送清單移除，重開後也找不到應留的拒收紀錄。 |
| 要改才能切換成員 | [onsen-client.ts L482–503](../plugins/telegram-http/onsen-client.ts#L482)、[onsen-claims.ts L263–276](../plugins/telegram-http/onsen-claims.ts#L263) | 排程結果 PUT 真正回了 404 時，本機移除 claim，Core 只收到 `in_session`，租約到期後同一工作可再次被領取。 |
| 只是觀察 | [onsen-client.ts L971–975](../plugins/telegram-http/onsen-client.ts#L971)、[L1092–1096](../plugins/telegram-http/onsen-client.ts#L1092) | FIFO 對同一結果只記首次和放棄兩筆 `[error]`，重啟仍會為同一次拒收再記退避的 `[warn]`。 |

**出版結論：`cbd55da` 不能出版給全隊。** 仍在舊拉取的成員也會換用 stdio。daemon 後啟、握手只完成一半、session 失效，都能使現有 TUI 收不到通知。指定的 Claude Code 2.1.332 還須驗證這些恢復情境，以及啟用環境白名單時能否啟動。

審查範圍是 `origin/chiron/v2-fix1` 的 `b075ac8..cbd55da`，依序核對 `cbd55da`、`7730637`、`cc2e1b8`、`83a7e94`。行號均指 `cbd55da`。契約對照使用測試台本機副本的 Fleet Core `docs/CONTRACT.md` §4b，含已定 54、80、86、87。

### 1. TUI 與 daemon 的連線

- **已建立的串流。** 實際 daemon 停 6 秒，用同一個 stdio PID、同一個 daemon 核發的 session 收到下一列一次，工具清單一致。另讓 loopback HTTP 替身連續 65 秒只回 503，整段共 22 次 GET、1 次 initialize，恢復後收到 1 則通知。GET 在同一次 fetch 裡持續退避，間隔上限 4 秒。
- **啟動與退出。** 先起 TUI、再開 daemon，第一個 initialize 得 `-32603`，daemon 上線後觀察 3 秒，收到 0 次 initialize、0 次 GET。關閉 stdin 時小程式正常退出，另一次殺掉小程式，已開的串流歸零。重新啟動連線會核發新 ID。本機 2.1.322 的 stdio 關閉處理沒有自動重啟分支，它的初連自動重試也只列入遠端 transport。交付端要能觀察失聯並恢復握手，特別是 daemon 在 TUI 之後才啟動的情形。
- **只斷半個握手。** 讓 initialize 成功、下一個 `notifications/initialized` 收一次 503，隨即恢復服務。相同連線上 `tools/list` 成功，3 秒內 GET 仍是 0。SDK 1.27.1 在該通知的 POST 收到 202 才開 GET。小程式只對有 id 的失敗請求回錯，無 id 的握手通知沒有補送或失聯訊號。恢復這個握手步驟時可以保留業務工具 POST 的單次執行。
- **session 失效。** 讓已連線的 daemon 忘記該 ID，原 GET 斷開後，兩次重連 GET 都得到 404，兩次新 `tools/list` 都回 `-32603`，initialize 總數仍是 1。真 daemon 的 GC 在 SSE 關閉超過 120 秒後可刪除 ID，重啟也只載入最近 64 個已核發 ID。修正需辨認過期 session、重新協商並重開通知，已送出的業務請求要向原呼叫者交代結果未明。[daemon 的清除與載入](../plugins/telegram-http/server.ts#L3992)
- **工具只送一次，結果有兩種。** 模擬工具已執行、HTTP 標頭還沒回就斷，stdio 收到 `-32603`。若已回 SSE 標頭才斷，SDK 已將讀取交給背景工作，小程式的 `http.send().catch` 接不到 EOF，客戶端設 500 ms，在 502 ms 收到自身的 `-32001`。兩種各只執行一次，下一個 list 正常。工具若有副作用，逾時本身無法證明有沒有生效。
- **Claude 的 stdio 行為。** 本機 2.1.322 的 `claude mcp list` 經 stdio 依序送 discover、initialize、initialized、list，經本版小程式連到真 daemon 取得 6 個工具。開 `CLAUDE_CODE_MCP_ALLOWLIST_ENV=1` 時子程序缺少埠，握手失敗，在測試註冊的 `env` 明列 `TELEGRAM_HTTP_PORT` 後又取得 6 個。子程序還需在 PATH 找得到 Bun、能解析 SDK，使用自訂 `MCP_TOKEN_DIR` 的部署也要傳到正確目錄。既有 daemon 測試直接替 SDK 子程序填了這些值，並驗證啟用 MCP token 檢查仍可重連。伺服器的 socket 辨識會從小程式 PID 向上找 Claude 祖先，最多找 24 層。[既有測試的啟動參數](../plugins/telegram-http/onsen-take-daemon.test.ts#L164)・[程序祖先辨識](../plugins/telegram-http/lanes.ts#L677)
- **兩支 daemon、舊設定與重開 TUI。** 小程式只連設定的 loopback 埠。兩支真 daemon 用不同埠和狀態目錄，各自只交給自己的客戶端，跨埠交付 0，同埠、不同狀態目錄時，A 持續監聽、B 等待綁埠。A 退出而 B 接管後，舊客戶端工具連錯兩次，B 的有效 session 數是 0。重新握手的新客戶端收到 1 則。Telegram 外掛只宣告一個 stdio 入口。分身的 HTTP 是 `/lane-mcp`，agent-inbox、Discord 也各有自己的 manifest。手動保留直連同一個 `/mcp` 的 HTTP 註冊才會重疊，兩種 transport 的設定簽章不同。實測無 lanes 的 pull 廣播在重疊期間 1 則送達 2 次，關閉舊連線、重開後的新訊息送達 1 次。另在舊 TUI 已關、新 TUI 還沒開時送入 1 則，重新連上後也只補送 1 次。舊快取和已在跑的 TUI 要載入新版，README、架構文件及 SETUP §13 仍有舊式說明。[分身設定](../plugins/telegram-http/lanes.ts#L5418)・[埠被占用時的處理](../plugins/telegram-http/server.ts#L5795)・[升級說明](../plugins/telegram-http/SETUP.md#L748)
- **舊拉取的影響。** 未啟用 take 的本機 daemon 繼續走 pull，雙埠測試中的 Item take 請求是 0。TUI 的收件與工具現在都經 stdio，握手故障直接影響 pull，共用的 Call 結果待送佇列也適用第 4 項的 404 處理。

### 2. 重啟時認領哪個回合

- **引用文字可覆寫收據。** 真 daemon 送出一列、尚未記到 intake 時停機。合成 transcript 中，A 收到真正的 channel 後停在工具呼叫，B 的 `<task-notification>` 摘錄 A 的 channel 並正常結束。重啟把收據綁給 B，對 A 的原 claim 依序回報 `in_session → completed`。線上 hook 本來會剔除背景通知內的 did。分身案例把相同車道標頭放在稍後輸入的引文第二行，也被記為正常退出。復原應辨認外層交付與其來源，引用文字不能取代已有的綁定。[線上 hook 的處理](../plugins/telegram-http/lanes-hooks/main-hook.py#L129)・[分身復原](../plugins/telegram-http/lanes.ts#L3892)
- **檔案順序不足以判定分支。** 同一 session 依序寫入 A、已綁列的 B、`parentUuid` 指向 A 的 assistant 結尾，真 daemon 把 B 報成 `completed`。這是合成的分支紀錄，未量測真 TUI 寫出此排列的頻率。應循可辨識的回合或父紀錄查證，遇到不一致時保留未決。
- **較晚才進來的列。** 在同一 prompt 給真 daemon 綁 A、B 兩列，唯一一筆結束紀錄比 B 的 `bound_at` 早 113 ms。復原 A 時呼叫 prompt 層級的 `finalStop`，B 也拿到停止標記，閒置後兩列都變成 `completed`。時間檢查要涵蓋每個 claim，包含同一回合由 PostToolUse 中途交入的列。
- **中途收件的另一種形狀。** 把真實格式的 channel did 放進 `attachment.queued_command.prompt`，下一行為正常 assistant 結尾，復原得到 0 份收據。相同外掛的 TurnWatch 已辨認這種紀錄，也區分排入時間和實際吸收時間。只有這份紀錄、又漏掉 intake hook 時，領取逾時後可能再交。
- **看過正常的情形。** 連續且各自有 prompt 的一般回合能區分，明示其他 session 和 `isSidechain` 的紀錄會跳過，復原只打開指定的 transcript。被阻擋的 Stop 摘要及後續工具活動能撤銷同一 prompt 的結束判定。正常復原的原 claim 保留自己的回覆編號，對外的主線編號為 `main`。

### 3. 分身交回主線

- **主線忙碌、重開、多列並行。** 真 daemon 搭配本機 Core 替身，讓兩列來源為 inbox 的警報帶著不同的 note 交回忙碌主線。兩列保持等待，daemon 重啟且主線閒置後，第一列在自己的 MCP 串流收到一次、正常完成。第二列第一次沒被接走後，Core 的新版列把 reason 從 `reassigned` 改為 `not_taken`。更新本機交付資料時整個替換 ItemRef，`main` 標記隨之消失。選串流的程式退回來源 `inbox`，即使主線的 Telegram MCP 還在線也收不到。第二列共三次 `not_taken` 後進入 `parked`，三次重跑同一情境都只送到第一列。修正應保留交回時選定的目的地，直到完成或 Core 明確改派。[交付目的地的選擇](../plugins/telegram-http/lanes-main.ts#L663)・[更新 ItemRef](../plugins/telegram-http/lanes-main.ts#L1567)
- **單列的 §54 路徑正常。** 即使分身尚在退出，閒置主線可以用新 claim 接手，交付內容依序為 note、換行、原文。原列只走一次 `in_session → reassigned → in_session → completed`。忙碌主線有 hook 接收合資格訊息，待批次的 mail 另循既有排程。[單列整合測試](../plugins/telegram-http/onsen-take-daemon.test.ts#L947)・[mail 批次測試](../plugins/telegram-http/onsen-take-daemon.test.ts#L396)

### 4. Call 與排程結果

- **普通 Call 的重送會擋住舊拉取的其他事件。** 對同一份輸入持續回 `403 not_authorized`，結果後面再排一筆獨立事件。跨重啟的兩次同步中，基準版對 Call 試了 1 次，後面的事件送出 1 次。候選版對 Call 試了 2 次，後面的事件送出 0 次。只要拒絕持續，普通事件就持續被擋。需要讓結果保有重試機會，也讓無關 FIFO 記錄繼續前進。Item 的優先回報已經可以越過這個阻塞。[FIFO 的失敗返回點](../plugins/telegram-http/onsen-client.ts#L1266)・[Item 回報順序](../plugins/telegram-http/onsen-client.ts#L1113)
- **查詢與結果 PUT 的 404 要分清。** 排程缺 call ID 時先查 run。讓查詢先回 `200 {"items":[]}`，重啟後本可查到 run。兩種排程路徑（FIFO、綁 claim）都只查 1 次，結果 PUT 為 0，待送 0，拒收檔卻記 HTTP 404。查詢回 200、內容只有一個左大括號也會得到同樣結果。上一版對此保留待送。至少應把無法解析的成功回應保留為可重試，並確認一次有效空清單是否具有永久消失的契約保證。[查詢 run](../plugins/telegram-http/onsen-client.ts#L1101)・[讀取成功回應](../plugins/telegram-http/onsen-client.ts#L1575)
- **拒收檔寫不進去。** 令 `rejected.jsonl` 暫時是目錄，直接 Call 及 claim 綁定排程各收到一次結果 PUT 404。恢復可寫路徑並重啟後，兩者都是 0 筆待送、0 筆歸檔，日誌卻寫著已移到拒收檔。FIFO 推進游標，綁 claim 的分支更先把 `abandoned` 寫入磁碟。兩條路都應在成功留存拒收紀錄後才能退休這次結果。[寫檔](../plugins/telegram-http/onsen-client.ts#L979)・[綁 claim 的寫入順序](../plugins/telegram-http/onsen-client.ts#L497)
- **真正的 PUT 404 與 §87。** 排程結果被拒絕後，連接器沒有謊報 `completed`，但會在本機確認失敗、放掉 held claim，Core 端只收到 `in_session`。把本機 Core 替身時鐘向前推 46 秒，原列回到可領狀態，再次 take 成功。執行若有外部效果，就有做第二次的風險。需為已消失的結果和仍存在的 Item 約定結案方式。[本機處理失敗回報](../plugins/telegram-http/onsen-claims.ts#L263)
- **正常重試及回報順序。** 直接 Call、FIFO 排程、綁 claim 排程，各測 400、401、403、409、422、429、500、503、網路中斷。跨重啟拒絕兩次後恢復成功，27/27 組都在第 3 次送成，4xx 的首次拒絕跨重啟只記一次 `[error]`。另測 422、重啟、422、404，得到 2 筆 `[error]`（首次、最後）和 2 筆退避的 `[warn]`（重啟前後各一）。真 404 且拒收檔可寫時會記最後放棄，停止重送。正常排程等結果成功才報完成，其他 Item 仍能回報。§80 的公開回報使用主線或分身識別，§86 的未讀 mail 回到 waiting 後也能重新處理。[§86 未讀 mail](../plugins/telegram-http/onsen-take.test.ts#L1946)・[§87 排程順序](../plugins/telegram-http/onsen-take.test.ts#L2030)・[最後拒收紀錄](../plugins/telegram-http/onsen-take.test.ts#L2094)

### 跑過的

| 本機測試 | 結果 |
|---|---|
| Bun 1.4.2，`onsen-take.test.ts` | 137/137 通過，870 次斷言 |
| `onsen-take-daemon.test.ts` | 108/108 通過，1,067 次斷言 |
| `onsen-calls.test.ts`、`onsen-spool-skip.test.ts` | 35/35 通過，173 次斷言。四檔合計 **280/280，2,110 次斷言** |
| 額外的本機故障與基準對照 | 47 個 Bun 案例，46 個符合所驗的現象（含確認缺陷），1 個要求「兩列都送達」的案例失敗，單獨重跑兩次也失敗。另跑 6 個 Python transport 情境，見第 1 節 |
| 真 Claude Code 2.1.322 CLI → stdio → 本版 daemon | 預設取得 6 個工具，啟用環境白名單後握手失敗，明列埠後又取得 6 個。此案例已含在上述 47 個中 |
| 本地執行 `tools/pre-push` 規則 | 379 項中，基準版失敗 2 項（清單第 57、304 行），候選版失敗 3 項，新增失敗為第 27 行仍要求舊 manifest 的 `headersHelper`。該條可改驗 stdio 入口和本機認證 |

### 跑不了的

- **Claude Code 2.1.332 互動 TUI 與 macOS 程序辨識。** 此 Linux 環境可執行的是 2.1.322。CLI 實測驗到 stdio 握手與工具清單，daemon 測試使用模擬的 peer PID 及 tmux，沒驗到指定版本在真 TUI 的程序監管、通知畫面和 macOS PID 辨識。
- **真 Core 的寫入生命週期。** 共用測試台限唯讀，未送出 take、report 或結果 PUT。以上狀態轉換使用本機 Core 替身，契約使用測試台的本機文件副本。未碰正式 agent、設定或 tmux。

### 要負責人定的問題

1. stdio 子程序退出後，全隊的恢復要求是同一個 TUI 自動接回，還是允許有明確失聯提示、由人手動重連？部署是否啟用 MCP 環境白名單，也會決定 manifest 需明列哪些值。
2. run 查詢的有效空清單是否足以證明永久消失？若結果 PUT 確實回 404、原 Item 還在 `in_session`，由哪一端結案、Core 應記什麼終態，才能維持 §87 並避免重做？

## 複審（5dac7ad）

本輪以 `85948d5` 的 17 項為準，逐項對照 `cbd55da..5dac7ad` 的七個提交。下列程式連結均指候選版。作者另存的 `last-*.txt` 在此環境沒有對應路徑，判定採用提交差異、實際執行結果及測試台同版 Fleet Core 契約。

### 上一輪 17 項

| # | 原發現 | 複審判定與依據 |
|---|---|---|
| 1 | TUI 比 daemon 早啟動或 stdio 子程序退出 | **stdio 退掉，HTTP 恢復仍有缺口。** 開始監聽後給主線 60 秒，逾時向既有 wrapper 請求一次。可以救回沒有 GET 的既有主線，也會打斷首條 GET 較慢的新主線。見下方計時。[啟動監看](../plugins/telegram-http/server.ts#L5811) |
| 2 | 工具可列、通知握手未完成 | **原 stdio 問題退掉，HTTP 判活部分修正。** 同一 session 的 `initialize`、`initialized`、`tools/list` 都成功但從未開 GET，會請求重開。另一條暫無 PID 的 GET 仍可讓監看提早結束。[串流判斷](../plugins/telegram-http/server.ts#L4173)・[PID 比對](../plugins/telegram-http/server.ts#L5818) |
| 3 | 遺失或換掉 session 後沿用失效 ID | **舊 client 退掉，啟動期有條件修復。** 已核發的 ID 可續用，陌生 ID 回 404。2.1.322 實機在 daemon 停機時清掉測試 session 清單後仍能自動連回。已連過一次後才失效，或等候期內未找到主線，這個啟動計時器不會再恢復連線。後續要靠原生客戶端重新握手或另行重開。[HTTP 的 ID 處理](../plugins/telegram-http/server.ts#L5581)・[計時器結束條件](../plugins/telegram-http/server.ts#L5824) |
| 4 | stdio 子程序拿不到白名單外的埠 | **退掉。** manifest 直接使用 HTTP URL，埠由 TUI 展開，已移除 `mcp-client.ts` 和 Bun 子程序。現有部署仍需提供 `TELEGRAM_HTTP_PORT`。[manifest](../plugins/telegram-http/.mcp.json#L4) |
| 5 | 工具 POST 的 SSE 已開、結果尚未送返即斷線 | **stdio 路徑退掉，工具結果未明留到之後。** 這七個提交沒有替已送出的工具建立執行收據。重新打開通知 GET 也無從確認該次工具的外部效果。[HTTP 入口](../plugins/telegram-http/.mcp.json#L4) |
| 6 | 出版 canary 缺 `headersHelper` | **已修。** 第 27 行恢復通過。整份檢查仍有兩個原已失敗的標記，見實測數字。[manifest](../plugins/telegram-http/.mcp.json#L6)・[canary](../tools/canaries.txt#L27) |
| 7 | 文件與 transport 不符、手動雙註冊會重送 | **文件及預設雙軌退掉，手動雙連仍在。** SETUP 已回到 HTTP。無 lanes 的 pull 成員若另開第二條獨立的 HTTP GET，同一則實收 2 次，關掉一條後下一則收 1 次。[設定說明](../plugins/telegram-http/SETUP.md#L216)・[廣播](../plugins/telegram-http/server.ts#L3930) |
| 8 | 主線引用 did、分身引用車道標頭也算交付 | **原來兩種引文已修。** 主線只取外層允許來源的開頭標籤，分身核對啟動時實際傳給 `-p` 的整段 SHA-256 及送出時間。主線仍只從文字認來源，沒有核對紀錄的 `origin.kind`。同一輸入含兩個並列 channel 時，只認出第一個 did。[主線收據](../plugins/telegram-http/onsen-turn-transcript.ts#L26)・[分身送出時記錄](../plugins/telegram-http/lanes.ts#L5439) |
| 9 | 同 session 交錯分支把 Stop 歸錯 | **仍在，兩個方向都實測到。** 新碼會排除另一支的父節點，但只保留當前回合。已完成的 A 能被重交，A 自己的擋停證據也能被漏掉。見下方 claim 歷程。[父節點處理](../plugins/telegram-http/onsen-turn-transcript.ts#L54) |
| 10 | 同一 prompt 中較晚綁定的主線列一起被結案 | **原主線案例已修。** 每列各驗建立、領取、綁入與收據時間，`finalStop` 只標記該列的 ItemRefs。分身在 Stop 中途併入警報有另一個未修的同類問題。[逐列判定](../plugins/telegram-http/lanes-main.ts#L266)・[限縮 Stop 範圍](../plugins/telegram-http/onsen-claims.ts#L309) |
| 11 | 唯一交付收據是 `queued_command` 時漏收 | **原案例已修。** 有可追溯父節點時，排隊附件能綁到正在進行的回合，採入時間包含前一筆 remove。本機 daemon 只靠該附件取得 did，原 claim 走到 `completed`。[吸收與時間](../plugins/telegram-http/onsen-turn-transcript.ts#L65) |
| 12 | 多列交回主線，第二列 `not_taken` 後走錯 inbox | **已修。** 第一列在回合內及 Stop 後確認期間，第二列仍在 waiting。另實際讓第二列逾時，兩次主線交付都帶原 note，第二次用新 claim 完成。原本三次後停放的情形沒有重現。[每回合選一列](../plugins/telegram-http/lanes-main.ts#L790)・[更新目的地與 note](../plugins/telegram-http/lanes-main.ts#L1579) |
| 13 | 舊拉取的直接 Call 結果 403 卡住後方 FIFO | **已修。** 直接 Call、未綁 claim 的排程結果移入各自的持久化紀錄，後方事件及另一份結果能送出。若排在結果前的普通事件持續 503，尚未轉出的結果仍會等在 FIFO，兩次同步均未嘗試 PUT。[轉存與推進游標](../plugins/telegram-http/onsen-client.ts#L1298) |
| 14 | 查不到 run 就製造 404 丟結果 | **原輸入已修，仍有不經結果 PUT 就退休的路徑。** 空陣列、破損 JSON、壞 ID、查詢 404 都可再查。查詢回 202、204、206 時會計成 PUT 成功。結果 PUT 回 303，轉向的 GET 回 404 時又會計為永久拒收。兩者都會遺失結果。[查詢與 PUT](../plugins/telegram-http/onsen-client.ts#L1151)・[接受與拒收判斷](../plugins/telegram-http/onsen-client.ts#L504) |
| 15 | 拒收檔寫不進去仍退休 | **已修。** 三條結果路徑各遇 1 次真正的 PUT 404。拒收檔不可寫及程序重開時仍保有待送，恢復後各留下 1 筆歸檔，PUT 各只有 1 次。既有案例還涵蓋追加成功、更新 ledger 前中斷的去重。[拒收處理](../plugins/telegram-http/onsen-client.ts#L525)・[歸檔去重](../plugins/telegram-http/onsen-client.ts#L1128) |
| 16 | 真 PUT 404 後原 Item 只到 `in_session`，租約到期可重領 | **原重領問題已修，契約例外待定。** 用原 claim 回報 `completed`，結果已拒收，Item 的完成有自己的確認。測試時鐘前進 46 秒也領不到第二次。測試台同版契約 §4b 已定 87 仍要求排程在看到完成時讀得到已收下的結果。[核對原 claim](../plugins/telegram-http/onsen-claims.ts#L323)・[跨重啟與租約案例](../plugins/telegram-http/onsen-take.test.ts#L2108) |
| 17 | 同次拒收在重啟後又記退避警告 | **原觀察已修。** 直接結果依序收到 422、重啟、422、404。兩版都記首次及最後 2 筆 error，退避 warn 由 2 筆降為 0 筆。歸檔本身失敗另有 warn。[每份結果的拒收記錄](../plugins/telegram-http/onsen-client.ts#L509) |

### 60 秒的起算與主線身分

關閉 Item take，使用實際的 Telegram daemon。先以同一 SDK 客戶端及原 MCP session 測量正常結束和強制中斷，再於私有 PTY 驗證實際 Claude Code TUI。暖啟從 daemon 恢復監聽起計，所有 wrapper 呼叫都在本機攔下並計數。

| 情境 | 實測 |
|---|---|
| SDK，daemon 停 1.7 秒再起 | 正常 SIGTERM 和 SIGKILL 各一輪。重新監聽後分別在 659、657 ms 發出成功的 GET。兩輪都列出 6 個工具，恢復後的新通知各收 1 次。各觀察 61.8 秒，重開請求 0，Item take 0。 |
| SDK，daemon 停 4 秒再起 | SDK 1.27.1 預設的兩次重連都在離線期間用完。兩種停機方式在第 59 秒均為 0 次重開，分別於 60.004、60.020 秒請求 1 次。當時主線確實沒有 GET。 |
| 實際 Claude Code 2.1.322，daemon 正常停 4 秒再起 | Linux 私有 PTY 以一般模式、`--bare` 各跑一次，兩次都已登記且有 GET。恢復監聽後兩輪都在約 3.94 秒觀察到 GET，同一 TUI PID、同一 Claude session，觀察至第 62 秒，重開都是 0 次。在停機時移走已核發的 MCP session 清單，約 3.94 秒也有 GET。保留、移走清單各重跑一次對照 daemon 紀錄，兩輪都是 TUI 主動開了新的 MCP session，wrapper 呼叫 0 次。 |
| 實際 Claude Code 2.1.322 先啟，4 秒後 daemon 才恢復監聽 | 私有 PTY 使用 `--bare` 冷啟。恢復監聽後第 24 ms 已看到 TUI 登記，約 3.54 秒觀察到首條 GET。保持同一 PID 與 Claude session 至第 64 秒，重開 0 次。 |
| 控制首條 GET 的冷啟測試 | 啟動後 2.6 秒才登記為 busy，工具清單已成功，先不開 GET。登記後 59 秒仍為 0，60.420 秒時已對該 PID 請求重開。攔下呼叫後，原程序首次 GET 仍得到 200。另一輪縮短門檻至 3.5 秒，於 daemon 起動後約 3.9 秒開 GET，重開 0 次。 |

若主線於 daemon 啟動後才登記，監看第一次讀到登記時會另給完整寬限。一般短重啟，只要主線 GET 在期限內恢復，就沒有誤重開。程式沒有檢查 busy 或啟動工作是否仍在進行，首條 GET 超過寬限的慢啟主線也會進入停止程序。這條 wrapper 路徑先對原 PID 送 TERM，三秒後仍在且符合程序檢查才送 KILL。每次啟動最多嘗試一次，更換 session 或 PID 會取消舊計時。[監看條件](../plugins/telegram-http/server.ts#L5824)・[實際停止順序](../plugins/telegram-http/channel-bot-control.ts#L1461)

另有兩個會漏掉失聯主線的窗口。其他程序的 GET 先開時，peer PID 要等預設 2.5 秒的客戶端就緒時間才登記，這段時間任何未知 PID 都被當成本主線。用替身回傳另一個 PID，確認 daemon 稍後辨認出它，再關掉該 GET。主線從未連上，3.5 秒門檻後觀察到 0 條串流、0 次重開。第二個窗口在登記截止前最後一個巡檢間隔，使用 3 秒門檻、第 2.4 秒登記，6.8 秒時仍為 0 次。程式會先判定截止，再讀登記。沒有設定 tmux 名稱或 wrapper 標籤、inbox-only 及 roamer 都不啟用此監看。[未知 PID 的處理](../plugins/telegram-http/server.ts#L5813)・[登記 peer 的時點](../plugins/telegram-http/server.ts#L5724)

### 重啟核對的兩種錯判

- **做完卻重交。** 真 daemon 向主線交 A，並取得 intake。停機期間的合成逐字稿依序寫 A、同 session 的 B、父節點明確指回 A 的正常回答及乾淨 Stop。重啟後原 claim 得到 `in_session → cut_person`。同一寄件人的下一則到來，A 實際被 take 2 次、交付 2 次。另一例是 Stop 先被攔下、同一條父鏈繼續執行並正常結束，原 claim 也得到 `cut_person`，因為第一次被攔的標記不會清掉。[回合選擇與結尾](../plugins/telegram-http/onsen-turn-transcript.ts#L61)・[復原時回報 cut](../plugins/telegram-http/lanes-main.ts#L274)
- **還沒做完卻結案。** A 寫了候選 `end_turn`，穿插 B，接著 A 自己的 Stop 摘要明示阻擋，父節點仍指向 A 的回答。重啟後原 claim 得到 `in_session → completed`。解析器只對目前的 B 核對父節點，因而略過原本足以否定 A 結束的紀錄。這兩個分支排列來自本機合成資料，未量測部署中的出現頻率。[單一目前回合](../plugins/telegram-http/onsen-turn-transcript.ts#L38)・[停止摘要](../plugins/telegram-http/onsen-turn-transcript.ts#L89)
- **分身的原 prompt 正確也可能多結一列。** 擷取實際啟動分身的 `-p`，寫入它的正常回答。稍後才加入同事件的第二個警報，實際 Stop hook 因交入新警報而擋停，隨即重啟，其間沒有第二個回答。第二列仍得 `in_session → completed`。真實 hook 把併入警報放在 `extra`，復原只排除 `steered`，隨後對整組回報。舊日誌沒有雜湊或送出時間、以及帶已交入 `steered` Item 的 run，走保守的 cut，已做過的工作仍可能再交。[併入紀錄](../plugins/telegram-http/lanes.ts#L3490)・[復原整組](../plugins/telegram-http/lanes.ts#L3891)・[回報各列](../plugins/telegram-http/lanes.ts#L3996)

### 舊拉取與結果寫入

用同一份直接 Call 結果持續回 403，後面排一筆獨立事件，同步、重啟、再同步。現行出版線的本機參考 `origin/main`、第三輪候選、第四輪候選的結果如下。只讀取 Git 物件比對版本。

| 版本 | 結果 PUT 次數 | 後方事件送出次數 | 最後的結果 |
|---|---:|---:|---|
| `6c1ee38`（`origin/main`） | 1 | 1 | 403 歸檔，待送 0 |
| `cbd55da` | 2 | 0 | 結果與事件都待送 |
| `5dac7ad` | 2 | 1 | 僅被拒結果待送 |

因此即使全員繼續 pull，升級也有行為改變。相對 `cbd55da`，主線由 stdio 改回 HTTP。相對 `6c1ee38`，HTTP manifest 與 helper 相同，但主線啟動監看增加了實際重開的可能。Call 與排程結果會另外落盤、個別重試並帶同一個冪等鍵，直接 Call 的結果遭 403 會保留待送。非結果的 Call 進度仍走原 FIFO，403 照原規則跳過。分身開始時多記 prompt 雜湊及時間，只有持有對應 Item 的復原與交回主線才走此次的 claim 處理。七個提交沒有更改舊拉取的收件選取或 ACK 程式。[Call 分流](../plugins/telegram-http/onsen-client.ts#L1298)・[啟動分身](../plugins/telegram-http/lanes.ts#L5436)・[舊拉取](../plugins/telegram-http/onsen-inbox.ts)

升級時仍有舊版 `abandoned` 待送紀錄的排程，有明確 Call ID 會接續核對拒收檔，持有的 Item 以原 claim 結案。保有收據但沒有 Call ID 的會重新查 run。若舊版本已把結果從待送清空，這次升級不會從拒收檔自動補送。[舊 ledger 移轉](../plugins/telegram-http/onsen-client.ts#L680)・[原 claim 的升級測試](../plugins/telegram-http/onsen-take.test.ts#L2134)

**永久丟失的判斷仍有兩個缺口。** 無 call ID 的排程先查 run。把 GET 的回應分別設為 202、204、206，FIFO 與綁 claim 兩路共六組全都只 GET 1 次、結果 PUT 0 次、待送 0、`calls_put` 卻加 1。三個綁 claim 案例還向 Core 替身報了原 Item 完成。另讓結果 PUT 回 303，預設 fetch 跟到另一資源，其 GET 回 404，直接 Call 和兩種排程共三組全寫了拒收檔。修好端點並重開後仍沒有重送。這些是 loopback 故障輸入，測試台正常查無 run 則回 200 空頁。接受結果須能證明對目標 Call 的結果寫入成功，永久拒收也須能證明 404 來自該次 PUT。[HTTP 回應來源](../plugins/telegram-http/onsen-client.ts#L1085)・[查詢與結果的分界](../plugins/telegram-http/onsen-client.ts#L1151)

### 跑過的

| 本環境執行的測試 | 結果 |
|---|---|
| Bun 1.4.2，`onsen-take.test.ts` | 141/141 通過，910 次斷言 |
| `onsen-take-daemon.test.ts` | 112/112 通過，1,126 次斷言 |
| `onsen-calls.test.ts`、`onsen-spool-skip.test.ts` | 35/35 通過，173 次斷言 |
| `onsen-inbox.test.ts`（舊拉取） | 21/21 通過，100 次斷言。以上五檔合計 **309/309，2,309 次斷言** |
| 本機結果重送、落盤與版本對照 | 44 個案例，另有 3 個 HTTP 轉向案例。直接 Call、FIFO 排程、綁 claim 排程各測 8 種 HTTP 拒收及斷線，27/27 組在第 3 次以相同鍵、相同內容成功，後方獨立事件各送 1 次。三種結果都測過拒收檔故障及重開。6 個 GET 假成功、3 個轉向後假 404 都重現。 |
| 真 daemon 與本機 Core 替身 | 5 個主線重啟案例、1 個分身 Stop 中途接警報案例、1 個交回主線案例。交回的兩列實收 1、2 次，第二列第一次實際等滿 20 秒才 `not_taken`，重領時 note 保留。 |
| 啟動監看、HTTP 通知 | 10 個受控案例，涵蓋 SIGTERM、SIGKILL、冷啟、其他 peer、工作階段更換與雙串流。另以 Linux Claude Code 2.1.322 私有 PTY 執行 6 次，含 2 次重跑核對新舊 MCP session，數字見上方計時表。 |
| 出版檢查 `tools/pre-push` | 本地執行兩版都回 exit 1。379 條中，`cbd55da` 過 376 條，`5dac7ad` 過 **377 條**。`headersHelper` 已通過，仍失敗的是原清單第 57 行的 `connectorClearHooks` 呼叫字串和第 304 行的 `runControlCallback` 函式簽章。[第 57 行](../tools/canaries.txt#L57)・[第 304 行](../tools/canaries.txt#L304) |
| 共用測試台唯讀 | GET 2 次，HTTP 200 兩次。`/api/onsen/v1/meta` 回 Fleet Core `0.42.3`、`b6483e8`。以專用測試 run 查 Call 清單，回空陣列。 |

額外案例合計執行 **70 次，354 次斷言符合實測結果**，包含確認缺陷與兩次實機重跑。另有兩次先行實驗預期「SDK 遇 4 秒停機後立即自行接回」，兩次都失敗。記錄 GET 時間並等滿 60 秒後，確認兩次重試都在停機期間用完。原生 TUI 第一次啟動停在新安裝的外部服務檢查，沒有建立 MCP 連線。以隔離的已完成初始設定及僅通 loopback 的客戶端重跑後才取得上表數字。

### 跑不了的

- **部署指定的 Claude Code 2.1.332、macOS 程序辨識及正式 wrapper 重生。** 本機可用的最近版本是 Linux 2.1.322。私有 PTY 可量到登記及 GET，wrapper 用替身計次，未量到 macOS 實際從 TERM 或 KILL 到新 TUI 可收通知的時間。作者在 SETUP 對 2.1.332 的紀錄是另一個環境的結果。[作者的測量](../plugins/telegram-http/SETUP.md#L613)
- **共用測試台的 take、report、結果 PUT 及真租約到期。** 測試台限唯讀，狀態轉移、結果重送與 46 秒後能否再領均以本機 Core 替身驗證。交錯逐字稿是合成輸入，無法據以估計正式環境的發生率。

### 要負責人定的問題

1. **新啟或忙碌的主線，什麼時候允許自動終止？** 如果首條 GET 尚未建立，但 TUI 已登記且有工作在進行，60 秒是否足以授權 TERM？是否要讓客戶端標出啟動或忙碌狀態，延後重開？其他程序的 GET 取消主線監看的情形已可重現，修正時應核實串流的歸屬。
2. **真結果 PUT 404 後，排程讀者要看到哪個終態？** 候選版歸檔拒收後，會用原 claim 報 `completed` 並防止重領。Fleet Core `b6483e8` 的 `docs/CONTRACT.md` §4b 已定 87（第 615 行）仍承諾排程看到 `completed` 時讀得到已收下的結果。須由連接器、Core 與排程負責人訂明 404 例外的終態和讀取方式。查詢回 2xx 或轉向後 GET 回 404 的兩組資料遺失可直接修。
3. **兩條既有的出版檢查如何驗收？** 兩條都在此次提交前已紅。請負責人確認清單所保護的清除 hook 行為和回呼介面，決定由哪個可執行檢查取代失準字串，或恢復檢查所要求的行為。
