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
