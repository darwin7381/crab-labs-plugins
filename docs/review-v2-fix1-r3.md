| 嚴重度 | 檔案與行 | 發現 |
|---|---|---|
| 會影響正式環境 | [.mcp.json L4](../plugins/telegram-http/.mcp.json#L4)、[mcp-client.ts L26–32](../plugins/telegram-http/mcp-client.ts#L26) | TUI 比 daemon 早起時，第一次 `initialize` 就失敗；stdio 子程序退出也會中斷工具和通知，恢復取決於 TUI 重新啟動連線。 |
| 會影響正式環境 | [mcp-client.ts L48–52](../plugins/telegram-http/mcp-client.ts#L48) | 握手途中 `notifications/initialized` 的 POST 失敗會被吞掉，之後工具可用，通知串流卻一直沒開。 |
| 會影響正式環境 | [mcp-client.ts L26–32](../plugins/telegram-http/mcp-client.ts#L26)、[server.ts L5561–5589](../plugins/telegram-http/server.ts#L5561) | 原 session 被清掉或同埠換成另一份狀態後，GET 的 404 會耗盡重連次數，後續工具繼續使用失效的 ID。 |
| 要改才能出版 | [.mcp.json L4–6](../plugins/telegram-http/.mcp.json#L4)、[mcp-client.ts L11–13](../plugins/telegram-http/mcp-client.ts#L11) | manifest 靠子程序繼承 `TELEGRAM_HTTP_PORT`；Claude Code 開啟 MCP 環境變數白名單時，小程式啟動即退出。 |
| 之後再做 | [mcp-client.ts L44–51](../plugins/telegram-http/mcp-client.ts#L44)、[server.ts L4200–4203](../plugins/telegram-http/server.ts#L4200) | 工具 POST 已開始回 SSE、尚未回 JSON-RPC 結果就斷線時，呼叫端要等自己的逾時，才知道結果無法確認。 |
| 要改才能出版 | [tools/canaries.txt L27](../tools/canaries.txt#L27) | 出版用的 pre-push 檢查仍要求 Telegram manifest 有 `headersHelper`，候選版新增一項失敗。 |
| 只是觀察 | [README.md L157](../plugins/telegram-http/README.md#L157)、[ARCHITECTURE.md L101](../plugins/telegram-http/ARCHITECTURE.md#L101)、[server.ts L3930–3945](../plugins/telegram-http/server.ts#L3930) | 舊說明仍指向 HTTP；另外保留手動 HTTP 註冊時，未開 lanes 的 pull 成員可以從兩條串流各收到同一則。 |
| 要改才能切換成員 | [onsen-turn-transcript.ts L39–49](../plugins/telegram-http/onsen-turn-transcript.ts#L39)、[lanes-main.ts L268](../plugins/telegram-http/lanes-main.ts#L268) | 背景任務引用交付編號會把未完成的主線列綁到引用者的回合；分身引用車道事件標頭也會被當成真正的交付。 |
| 要改才能切換成員 | [onsen-turn-transcript.ts L35–37、55–62](../plugins/telegram-http/onsen-turn-transcript.ts#L35) | 同一 session 的分支紀錄交錯時，結束證據歸給檔案中最近的 user，可能把另一個 prompt 的工作報成完成。 |
| 要改才能切換成員 | [lanes-main.ts L275–279](../plugins/telegram-http/lanes-main.ts#L275)、[onsen-claims.ts L304–309](../plugins/telegram-http/onsen-claims.ts#L304) | 同一 prompt 較早的一列通過時間檢查，`finalStop` 會連較晚才交入的列一起標成已結束。 |
| 要改才能切換成員 | [onsen-turn-transcript.ts L32–46](../plugins/telegram-http/onsen-turn-transcript.ts#L32)、[onsen-status.ts L829–837](../plugins/telegram-http/onsen-status.ts#L829) | 回合中吸收的 `queued_command` 若是唯一一筆交付收據，重啟核對讀不到它，已做完的工作可能再交一次。 |

**出版結論：`cbd55da` 不能出版給全隊。** 已建立的通知串流能撐過長停機；首次握手、失效的 session，以及受限環境下的 stdio 啟動都會讓既有 pull 成員失聯。修正後，出版驗收應在指定的 Claude Code 2.1.332 上包含這三種情況。

審查範圍是 `origin/chiron/v2-fix1` 的 `b075ac8..cbd55da`，依序核對 `cbd55da`、`7730637`、`cc2e1b8`、`83a7e94`。行號均指 `cbd55da`。契約對照使用測試台本機副本的 Fleet Core `docs/CONTRACT.md` §4b，含已定 54、80、86、87。

### 1. TUI 與 daemon 的連線

- **已建立的串流。** 實際 daemon 停 6 秒，用同一個 stdio PID、同一個 daemon 核發的 session 收到下一列一次，工具清單一致。另讓 loopback HTTP 替身連續 65 秒只回 503，整段共 22 次 GET、1 次 initialize，恢復後收到 1 則通知。GET 在同一次 fetch 裡持續退避，間隔上限 4 秒。
- **啟動與退出。** 先起 TUI、再開 daemon，第一個 initialize 得 `-32603`，daemon 上線後觀察 3 秒，收到 0 次 initialize、0 次 GET。關閉 stdin 時小程式正常退出；另一次殺掉小程式，已開的串流歸零。重新啟動連線會核發新 ID。本機 2.1.322 的 stdio 關閉處理沒有自動重啟分支，它的初連自動重試也只列入遠端 transport。交付端要能觀察失聯並恢復握手，特別是 daemon 在 TUI 之後才啟動的情形。
- **只斷半個握手。** 讓 initialize 成功、下一個 `notifications/initialized` 收一次 503，隨即恢復服務。相同連線上 `tools/list` 成功，3 秒內 GET 仍是 0。SDK 1.27.1 在該通知的 POST 收到 202 才開 GET。小程式只對有 id 的失敗請求回錯，無 id 的握手通知沒有補送或失聯訊號。恢復這個握手步驟時可以保留業務工具 POST 的單次執行。
- **session 失效。** 讓已連線的 daemon 忘記該 ID，原 GET 斷開後，兩次重連 GET 都得到 404；兩次新 `tools/list` 都回 `-32603`，initialize 總數仍是 1。真 daemon 的 GC 在 SSE 關閉超過 120 秒後可刪除 ID，重啟也只載入最近 64 個已核發 ID。修正需辨認過期 session、重新協商並重開通知，已送出的業務請求要向原呼叫者交代結果未明。[daemon 的清除與載入](../plugins/telegram-http/server.ts#L3992)
- **工具只送一次，結果有兩種。** 模擬工具已執行、HTTP 標頭還沒回就斷，stdio 收到 `-32603`。若已回 SSE 標頭才斷，SDK 已將讀取交給背景工作，小程式的 `http.send().catch` 接不到 EOF；客戶端設 500 ms，在 502 ms 收到自身的 `-32001`。兩種各只執行一次，下一個 list 正常。工具若有副作用，逾時本身無法證明有沒有生效。
- **Claude 的 stdio 行為。** 本機 2.1.322 的 `claude mcp list` 經 stdio 依序送 discover、initialize、initialized、list，經本版小程式連到真 daemon 取得 6 個工具。開 `CLAUDE_CODE_MCP_ALLOWLIST_ENV=1` 時子程序缺少埠，握手失敗；在測試註冊的 `env` 明列 `TELEGRAM_HTTP_PORT` 後又取得 6 個。子程序還需在 PATH 找得到 Bun、能解析 SDK，使用自訂 `MCP_TOKEN_DIR` 的部署也要傳到正確目錄。既有 daemon 測試直接替 SDK 子程序填了這些值。[既有測試的啟動參數](../plugins/telegram-http/onsen-take-daemon.test.ts#L164)
- **兩支 daemon、舊設定與重開 TUI。** 小程式只連設定的 loopback 埠。兩支真 daemon 用不同埠和狀態目錄，各自只交給自己的客戶端，跨埠交付 0；同一埠的監聽另有最多 10 次的 bind 重試。Telegram 外掛只宣告一個 stdio 入口。分身的 HTTP 是 `/lane-mcp`；agent-inbox、Discord 也各有自己的 manifest。手動保留直連同一個 `/mcp` 的 HTTP 註冊才會重疊，兩種 transport 的設定簽章不同。實測無 lanes 的 pull 廣播在重疊期間 1 則送達 2 次，關閉舊連線、重開後的新訊息送達 1 次。舊快取和已在跑的 TUI 要載入新版；README、架構文件及 SETUP §13 仍有舊式說明。[分身設定](../plugins/telegram-http/lanes.ts#L5418)・[埠被占用時的處理](../plugins/telegram-http/server.ts#L5795)・[升級說明](../plugins/telegram-http/SETUP.md#L748)
- **舊拉取的影響。** 未啟用 take 的本機 daemon 繼續走 pull，雙埠測試中的 Item take 請求是 0。TUI 的收件與工具現在都經 stdio，握手故障直接影響 pull；共用的 Call 結果待送佇列也適用第 4 項的 404 處理。

### 2. 重啟時認領哪個回合

- **引用文字可覆寫收據。** 真 daemon 送出一列、尚未記到 intake 時停機。合成 transcript 中，A 收到真正的 channel 後停在工具呼叫，B 的 `<task-notification>` 摘錄 A 的 channel 並正常結束。重啟把收據綁給 B，對 A 的原 claim 依序回報 `in_session → completed`。線上 hook 本來會剔除背景通知內的 did。分身案例把相同車道標頭放在稍後輸入的引文第二行，也被記為正常退出。復原應辨認外層交付與其來源，引用文字不能取代已有的綁定。[線上 hook 的處理](../plugins/telegram-http/lanes-hooks/main-hook.py#L129)・[分身復原](../plugins/telegram-http/lanes.ts#L3892)
- **檔案順序不足以判定分支。** 同一 session 依序寫入 A、已綁列的 B、`parentUuid` 指向 A 的 assistant 結尾，真 daemon 把 B 報成 `completed`。這是合成的分支紀錄，未量測真 TUI 寫出此排列的頻率。應循可辨識的回合或父紀錄查證，遇到不一致時保留未決。
- **較晚才進來的列。** 在同一 prompt 給真 daemon 綁 A、B 兩列，唯一一筆結束紀錄比 B 的 `bound_at` 早 113 ms。復原 A 時呼叫 prompt 層級的 `finalStop`，B 也拿到停止標記；閒置後兩列都變成 `completed`。時間檢查要涵蓋每個 claim，包含同一回合由 PostToolUse 中途交入的列。
- **中途收件的另一種形狀。** 把真實格式的 channel did 放進 `attachment.queued_command.prompt`，下一行為正常 assistant 結尾；復原得到 0 份收據。相同外掛的 TurnWatch 已辨認這種紀錄，也區分排入時間和實際吸收時間。只有這份紀錄、又漏掉 intake hook 時，領取逾時後可能再交。
- **看過正常的情形。** 連續且各自有 prompt 的一般回合能區分，明示其他 session 和 `isSidechain` 的紀錄會跳過，復原只打開指定的 transcript。被阻擋的 Stop 摘要及後續工具活動能撤銷同一 prompt 的結束判定。正常復原的原 claim 保留自己的回覆編號，對外的主線編號為 `main`。
