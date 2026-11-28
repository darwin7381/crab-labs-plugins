| 嚴重度 | 檔案與行（待審版 `3f3308d`） | 一句話 |
| --- | --- | --- |
| P1 阻擋 | [onsen-inbox.ts:296](../plugins/telegram-http/onsen-inbox.ts#L296)、[server.ts:608](../plugins/telegram-http/server.ts#L608) | 上線前一小時已排進 pull 的 `/model opus` 在啟動時第一次交付，把同一個原生主對話從 Sonnet 5.5 換成 Opus 5.5。 |
| P1 阻擋 | [model-control.ts:33](../plugins/telegram-http/model-control.ts#L33)、[screen-status.ts:286](../plugins/telegram-http/screen-status.ts#L286) | 畫面保留舊上限選項、下方已開 Help 時，啟動監看仍按了一次 Enter。 |
| P1 阻擋 | [onsen-status.ts:1334](../plugins/telegram-http/onsen-status.ts#L1334)、[model-control.ts:121](../plugins/telegram-http/model-control.ts#L121) | lanes 關閉、主格的登記暫缺時，同工作區的旁格收到了指令，Joey 得到 ✅，主格的模型仍是 Sonnet。 |
| P1 阻擋 | [server.ts:587](../plugins/telegram-http/server.ts#L587)、[server.ts:608](../plugins/telegram-http/server.ts#L608)、[inbound.ts:393](../plugins/telegram-http/telegram-bridge/inbound.ts#L393) | bridge 把明寫給另一隻 bot 的指令交到本機時，待審版會刪掉收件 bot 名稱，替本機主格換模並回 ✅。 |
| P1 阻擋 | [pane-look.ts:114](../plugins/telegram-http/pane-look.ts#L114)、[channel-bot-control.ts:133](../plugins/telegram-http/channel-bot-control.ts#L133) | 驗格後到送鍵前若 tmux server 重建，另一個 session 重用的 `%0` 可以收到整行指令及 Enter。 |
| P1 阻擋 | [channel-bot-control.ts:1407](../plugins/telegram-http/channel-bot-control.ts#L1407)、[server.ts:4824](../plugins/telegram-http/server.ts#L4824)、[server.ts:514](../plugins/telegram-http/server.ts#L514) | 已回 200 的閒置主格指令，遇到驗證中重開或結果訊息被拒，重送都只得 `duplicate`，Joey 收到 0 則。 |
| P1 阻擋 | [model-transcript.ts:125](../plugins/telegram-http/model-transcript.ts#L125)、[model-transcript.ts:134](../plugins/telegram-http/model-transcript.ts#L134) | 還原先前同 UUID 的成功紀錄可把 override 寫回舊值，新建 JSONL 中的舊尾列也能遮掉真正的新成功。 |
| P1 阻擋 | [atomic-json.ts:30](../plugins/telegram-http/atomic-json.ts#L30)、[model-transcript.ts:154](../plugins/telegram-http/model-transcript.ts#L154) | 負責人若在最後一次比對與 rename 之間更新登記，連接器會把新的 `model` 和其他欄位一起蓋回。 |
| P2 | [model-control.ts:22](../plugins/telegram-http/model-control.ts#L22)、[screen-status.ts:201](../plugins/telegram-http/screen-status.ts#L201)、[screen-status.ts:238](../plugins/telegram-http/screen-status.ts#L238) | 確認選項換行可以漏掉模型限定詞，只有直線字元 `│` 的草稿也會被判成空白而收到指令。 |
| P2 | [model-transcript.ts:37](../plugins/telegram-http/model-transcript.ts#L37)、[model-control.ts:155](../plugins/telegram-http/model-control.ts#L155) | 送出後同一主對話的 JSONL 被換成新 inode，新的成功已寫對 override，TG 卻回「沒換成」。 |
| P2 相容性 | [channel-bot-control.ts:1406](../plugins/telegram-http/channel-bot-control.ts#L1406)、[channel-bot-control.ts:808](../plugins/telegram-http/channel-bot-control.ts#L808) | 在預設 session scope 下，基準版會還原整機模型預設，待審版把原生 CLI 存下的 Opus 留在共用設定。 |
| P2 相容性 | [server.ts:4229](../plugins/telegram-http/server.ts#L4229)、[model-control.ts:116](../plugins/telegram-http/model-control.ts#L116)、[lanes.ts:4018](../plugins/telegram-http/lanes.ts#L4018) | lanes 看得到上限選單、暫時認不出主格時，待審版報「選單已經不在」，選單仍留在畫面上，也沒有把選項再交給 Joey。 |
| P3 相容性 | [onsen-status.ts:1241](../plugins/telegram-http/onsen-status.ts#L1241)、[atomic-json.ts:25](../plugins/telegram-http/atomic-json.ts#L25) | 換模監看能改變一般狀態讀到的主線，共用 JSON 寫入器在嚴格 umask 下也會留下不同的權限。 |

# 換模型最小版出版審查

基準是 `origin/main@1310d50`，待審的是 `origin/chiron/model-switch-min@3f3308d`。在 txmonster 以原生 Claude Code 2.1.322、私有 tmux 和實際的 inbox 與 Telegram daemon 重現上線改模。模型 API 與 Onsen 都由 `127.0.0.1` 替身回答。

## 上線、主格和 TG 回覆

1. **舊 pull 改了仍在跑的模型（規則 5）。** 先讓原生主線完成一個 Sonnet 回合。在兩個 daemon 啟動前，收件替身已有一筆一小時前的 TG 指令 `/model opus`，`acked_seq=0`。測試沿用 CLI 自己寫的登記與 JSONL。啟動後沒有新增 TG 訊息，舊項目卻被 ACK 至 1，主線出現一筆成功、Joey 收到一則 ✅。兩次模型 API 請求依序是 `claude-sonnet-5-5` 和 `claude-opus-5-5`，manifest 是 `model=sonnet`、`model_override=claude-opus-5-5`。換一個新環境，只把舊指令改成 `/model@fixture_bot opus`，得到相同的兩次模型請求、1 次 ACK 和 1 則 ✅。pull 本來就會交付未 ACK 的項目，`sent_at` 隨訊息到達，但換模入口沒有判斷出版切點。[首次 pull 的起點](../plugins/telegram-http/onsen-inbox.ts#L296) · [TG 交付入口](../plugins/telegram-http/server.ts#L4823)
2. **沒有 TG 指令也會送鍵（規則 5）。** 在私有 tmux 留一段帶游標的舊上限選項，其下另畫 Help 邊界和 `Esc to cancel`。首次 poll 的 Enter 已由顯示 Help 的測試 TUI 收到。解析器從目前頁尾往上讀 40 行，必要時延伸到選單邊界，把上一區的選項和這一區的頁尾拼在一起。對照同一份監看程式，單獨顯示空輸入框、一般草稿、模型選單、既有 Yes/No 框各收 0 鍵，真正的上限選單收 1 次 Enter，五組既有 override 都保留。另有基準版就存在的值班員規則，無人操作且確認框停留超過停滯時間時可按 Esc。此行為出現在後續巡查。[選項及頁尾](../plugins/telegram-http/screen-status.ts#L307) · [啟動 poll](../plugins/telegram-http/server.ts#L4444) · [值班員的 Esc 測試](../plugins/telegram-http/duty-officer-wo168.test.ts#L172)
3. **唯一候選可能只剩旁格（規則 2、3、4）。** 兩個記錄收鍵的測試 TUI 共用同一個工作區和 tmux session。兩筆登記都在時，TG 得到「找不到」，旁格收 0 鍵。只移走主格的登記檔，兩個行程都繼續跑，焦點仍在主格 `%0`。再送 `/model haiku`，旁格 `%1` 收到一次指令及 Enter，旁格的 JSONL 觸發 ✅ 和工作區的 Haiku override。主格仍是 Sonnet。另一例讓唯一帶相同 cwd 的互動行程在指定 tmux 之外、登記缺 `tmux`，實際綁定回 null，它的成功紀錄仍寫進 manifest。監看在驗格前就採信這份 transcript。[候選過濾](../plugins/telegram-http/onsen-status.ts#L1330) · [從登記組主線](../plugins/telegram-http/server.ts#L4423) · [寫入與驗格的先後](../plugins/telegram-http/model-control.ts#L118)
4. **重用 pane 編號的時間差（規則 3）。** 保留正確主格直到最後一次讀屏完成，於送鍵前重建同一私有 socket 的 tmux server。新建的另一個 session 取得相同 `%0`，其 `cat` 收到 `/model opus`，最後回「沒換成」。這是刻意控制的交錯。一般分割、切換視窗和讀屏前重建，分支自帶的隔離測試均可擋住。[驗格](../plugins/telegram-http/pane-look.ts#L114) · [送鍵](../plugins/telegram-http/channel-bot-control.ts#L132) · [一般切格測試](../plugins/telegram-http/main-pane-binding.test.ts#L10)
5. **兩條 0 回覆路徑（規則 3、4）。** 對 allowlist 內的 TG 訊息走實際 `POST /onsen/person`。第一組讓閒置主格收鍵，扣住成功列，200／`handled_here=true` 後重啟 connector 並用相同 ID 重交。第二組讓切換成功，只讓本機接收端對唯一一則結果回 403，隨即恢復並重交。兩組重交都回 200／`duplicate=true`。接收端各接受 **0 則回覆**，第二組有 1 次寫入嘗試。基準版走相同收件入口，在 200 前已有 1 則通知。待審版對閒置主格直接開背景工作，送結果失敗也只寫 log。[背景執行](../plugins/telegram-http/channel-bot-control.ts#L1405) · [去重](../plugins/telegram-http/server.ts#L4786) · [結果寫入失敗](../plugins/telegram-http/server.ts#L511)

6. **明寫給另一隻 bot 的指令（規則 3）。** 同一位 allowlist 使用者的私訊 update 寫 `/model@other_bot opus`，兩版都交給名為 `fixture_bot` 的真實 bridge 路由函式。它保留全文並交給本機成員的 pull。用相同的兩個 daemon 與測試 TUI，基準版 ACK 1、當普通 MCP 文字交付 1 筆、送鍵 0 次。待審版也 ACK 1，卻打入一次 `/model opus`，寫 Opus override 並回 1 則 ✅。連接器將首詞換成 `/model` 前只剝掉後綴，沒有比對收件 bot。這組從已收到的 update 開始，真實 Telegram 對這種私訊的交付未驗證。[bridge 保留收件成員與原文](../plugins/telegram-http/telegram-bridge/inbound.ts#L393) · [指令正規化](../plugins/telegram-http/server.ts#L608)

## Transcript、登記和確認框

- **還原紀錄（規則 2、5）。** 在已知檔依次追加 Opus、Haiku 成功，各讀一次，再原封不動追加第一組 JSONL，保留 UUID、session 和 timestamp。override 依次是 Opus → Haiku → Opus，實際只有兩次選擇。程式以輸出位移和 daemon 啟動時間判斷，沒有辨認同一事件。另一組在首次出現的檔案先放當次 Opus、尾端放 2020 年的 Haiku。第一次讀取及再讀都顯示 Haiku、保留原 override，漏掉 Opus。固定到同一毫秒時，啟動前已產生、啟動後才還原到新檔的舊列也會通過 `>= started`。對照組在已知檔追加嚴格早於啟動的列則被略過。另以 2.1.322 原生 `--resume` 重開同一 session，讓讀取器在登記出現前啟動。恢復前後各有同一筆成功（UUID 和時間相同），transcript 顯示 Opus，既有 override 保留。上述會出錯的檔案排列可重現，原生 CLI 寫出它們的頻率不確定。[逆向配對](../plugins/telegram-http/model-transcript.ts#L76) · [還原與新檔判斷](../plugins/telegram-http/model-transcript.ts#L125)
- **登記層（規則 1、2）。** 一般路徑只改 `model_override`，選回登記等級會刪除它。競寫例在比對舊內容成功後、實際 rename 前插入負責人的更新，實測 `{model: haiku, marker: 2}` 被較早的 `{model: sonnet, marker: 1}` 加上新 override 取代。整份檔案的原子替換讓讀者取得完整 JSON。登記的最後一次更新仍會遺失。[比對與替換](../plugins/telegram-http/atomic-json.ts#L30)
- **當次結果（規則 4）。** 在送出後原子替換同一路徑的 JSONL，再寫入帶當次時間的完整 Opus 成功對。manifest 立即變成 Opus，指令送出一次，期限後回「沒換成」。監看的新檔規則接受它，指令的 `afterMark` 要求原 inode。實機上換檔的頻率不確定。[送出前記號](../plugins/telegram-http/model-control.ts#L149) · [inode 檢查](../plugins/telegram-http/model-transcript.ts#L37)
- **草稿與確認（規則 3）。** 把原生輸入畫面夾具的 `hello there` 換成單一 `│`，控制器送出了指令及 Enter。在另一個窄版確認框重播裡，Yes 選項第一行寫 `Opus 4.6`、下一行是 `(1M context)`，一般 Opus 請求仍多按一次 Enter。這次量的是按鍵。題目已接受的 2.1.322／2.1.332 成功列省略 `[1m]`、其後回不符，照既定規格處理。[輸入框字元](../plugins/telegram-http/screen-status.ts#L238) · [確認目標](../plugins/telegram-http/model-control.ts#L27)

## 走 pull 的成員

一般 pull 的取件、重交和 ACK 實作在兩版相同。用兩個實際 daemon 各跑一輪，依序交付 `/help`、普通文字及第一筆重複件。兩版都交付 2 筆、去重 1 筆、ACK 至 3。主線各收到 1 則普通文字，本機接收端各收到 1 則逐位元相同的 help 回覆。roamer 和 inbox-only 都不會裝入新的換模監看，啟用舊 pull 的成員仍有自己的 TG connector。[pull 路由](../plugins/telegram-http/server.ts#L5122) · [角色判定](../plugins/telegram-http/server.ts#L160) · [監看啟用條件](../plugins/telegram-http/server.ts#L4434)

五條以外實測到四個差異。

- 兩版都用原生 2.1.322，以預設的 session scope 執行 `/model opus`。切換前，兩版的 `~/.claude/settings.json` 都設定 `model=sonnet`。兩個主對話的下一次模型請求都是 Opus 5.5。基準版把共用設定還原為 `sonnet`，待審版留下 `opus`。這會影響之後依賴共用預設的新 session。正式機有哪些啟動路徑依賴它不確定。[session scope](../plugins/telegram-http/channel-bot-control.ts#L525) · [舊處理器的還原](../plugins/telegram-http/channel-bot-control.ts#L808)
- 一筆新登記有有效 PID、cwd、session、狀態，缺 `procStart`。在下一次重寫只寫到 `{` 時讀一般狀態。同樣的連線條件下，基準版報 `no_registration`，待審版若剛做過換模輪詢，會取共享快取報 `idle`。這時新的換模判斷本身仍會拒絕。[控制讀取留下快取](../plugins/telegram-http/onsen-status.ts#L1256) · [一般狀態使用處](../plugins/telegram-http/onsen-status.ts#L1412)
- 以 `umask 077` 寫回原權限為 `0644` 的測試設定檔，共用 JSON 寫入器在基準版留下 `0600`，待審版留下 `0644`。既有 `/effort` 等呼叫者也會走這段。原權限已是 `0600` 的檔案沒有這個差異。[共用寫入器](../plugins/telegram-http/atomic-json.ts#L24) · [effort 還原](../plugins/telegram-http/channel-bot-control.ts#L500)
- 主線遇上限時，lanes 仍能從指定 tmux 讀到「Stop and wait for limit to reset」。在同一個私有 tmux 讓主格登記暫缺，待審版的驅動器回 `gone`、送 0 鍵，再擷取仍見原選單。基準版對同一畫面選了等待，回 `ok`。待審版收到 `gone` 會記「選單已經不在」並回 `asks: false`，略過重送選項。[驅動器](../plugins/telegram-http/server.ts#L4229) · [重送條件](../plugins/telegram-http/lanes.ts#L4020) · [通知的判斷](../plugins/telegram-http/lanes.ts#L413)

## 在這個環境跑過的

在 `txmonster01-trx40-btoffice`（Linux，Bun 1.4.2，tmux 3.6）遞迴列舉兩版 `plugins/telegram-http` 追蹤的測試檔，含子套件。每檔用獨立行程跑一次 `bun test ./<檔名>`，以下是同一輪的原始數字。兩版均使用離線依賴、獨立 HOME 和 repo 內暫存目錄。測試用 tmux socket 和一個測試寫死的 `/tmp/w215*` 前綴映到該目錄。HTTP 只准連 `127.0.0.1`，禁用檔名的開檔要求在系統層攔下。

| 版本與範圍 | 執行檔數 | 通過檔數（退出 0） | 案例通過 | 失敗（含 setup） | skip | expect 次數 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `1310d50` 全套 | 253 | 234 | 1,969 | 58 | 11 | 16,980 |
| `3f3308d` 全套 | 256 | 237 | 1,985 | 58 | 11 | 17,097 |
| 待審版中的原有檔 | 253 | 234 | 1,969 | 58 | 11 | 16,983 |
| 待審版新增檔 | 3 | 3 | 16 | 0 | 0 | 114 |

共同 253 檔逐一比對失敗名稱、通過、失敗與 skip 數，差異為 0。新增三檔分別通過主格綁定 3 例、控制 6 例、transcript 7 例。共同檔多出的 3 次 expect 來自 `wo197-final` 遍歷程式檔的斷言。[逐檔斷言](../plugins/telegram-http/wo197-final.test.ts#L137)

全套的 58 敗中，56 個停在禁用的夾具，另外兩個有實際斷言結果。

- Actions 的重開測試預期 4 份提示副本，兩版都讀到 6 份。前一例已建提示，卻在初始化 inbox 時中斷，留下兩份副本。保留原順序、只略過兩個需建 `mesh-credential` 的案例，兩版各 10 通過、0 失敗、116 個斷言。[建立提示](../plugins/telegram-http/onsen-actions-daemon.test.ts#L414) · [副本數斷言](../plugins/telegram-http/onsen-actions-daemon.test.ts#L472)
- Observation 的心跳案例兩版都預期送 1 次、收到 2 次。它設定 60 ms 的心跳，程式在資料恰好 60 ms 時仍允許再送。該測試與受測程式在兩版相同。[測試斷言](../plugins/telegram-http/onsen-observation.test.ts#L95) · [時間邊界](../plugins/telegram-http/onsen-observation.ts#L96)

診斷輪出現過兩個僅在待審版失敗的案例，均已逐一重跑。

- `lanes-m3-obligations` 的「移交後無回報，第二次 Stop」一次撞到 Bun 預設 5 秒。基準當輪 55 通過，待審版 54 通過、1 逾時。保留相同期限再跑兩輪，兩版每輪都 55 通過。該測試與受測的 lanes 移交程式在兩版相同。[測試](../plugins/telegram-http/lanes-m3-obligations.test.ts#L1233)
- `onsen-take-daemon` 的 `lane exit timeout spools cut` 在清理時發現 fixture 行程群組仍存在。該輪兩版各 4 敗，基準獨有的是 pull probe 404 那一例。測試執行器及時回收孤兒行程後，兩版各再跑完整檔，連續三輪都 40 通過、0 失敗。[清理錯誤](../plugins/telegram-http/onsen-take-daemon.test.ts#L33) · [lane exit 案例](../plugins/telegram-http/onsen-take-daemon.test.ts#L511)

另跑了 5 個審查用測試檔，15 例、59 個斷言全部通過，涵蓋保留或刪除 override、歷史重播、檔案替換、競寫、分格、選單與草稿等路徑。正常的忙碌回合先送 1 則「正在等」，回到空白提示後只打 1 次。分支自帶測試也通過同目標確認、不同或不明目標不按、等候時出現草稿或選單就回覆，以及逾時不重送。[控制測試](../plugins/telegram-http/model-control.test.ts#L34)

6 組可比對的原生 2.1.322 實驗中，模型 API 替身共記下 13 次回合請求。舊 pull 2 組，兩版的一般 `/model opus` 各 1 組，待審版 `/model default` 1 組，另有同一 session 的 `--resume` 1 組。原生 default 的成功列帶有 `Opus 5.5 (default)`，得到 1 則 ✅。雙 daemon 的回覆、去重、旁格與舊選單驗證另走本機 HTTP，前文所列數字均未加進全套表。

## 在這個環境跑不了的

- 兩版各有 56 個失敗直接發生在建立禁用憑證夾具時。`auth.json` 38、`mesh-credential` 12、`.env` 3、`.secrets` 下的檔案 2、`*.credential` 1。部分檔案停在 `beforeAll`，Bun 只記 1 敗，後續案例沒有執行。
- 兩版各 11 個原生 skip。2 個需要 Genesis 的時鐘 shim，1 個限定 macOS 的 launchd／lsof，8 個需要未隨 repo 提供的畫面標註、regions、JCS、已錄例外或 Python 驗證器。[畫面參考資料](../plugins/telegram-http/screen-status.test.ts#L103) · [錄製例外](../plugins/telegram-http/screen-status-recorded.test.ts#L66) · [驗證器](../plugins/telegram-http/screen-status-observation.test.ts#L276)
- 指定的兩個版本中，本機可執行 2.1.322。2.1.332 的覆蓋限於分支夾具。Mac mini 監控程式在 repo 之外，實際啟動參數、其他代理依賴共用預設的數量，以及正式環境出現混合畫面或歷史重排的頻率均未驗證。依本次範圍，測試台、正式機、真實 TG 收件人皆未接觸。

## 要負責人定的問題

1. 上線前已排隊、尚未 ACK 的 `/model` 應用哪個已記錄的切點辨識？Joey 應收到哪句「舊指令未執行」？原生實測已確認，沿用現行首次交付行為會在上線時改模。
2. 關閉 lanes 的 pull 成員，以哪個資料源登記的 session／PID 或 pane 認定主對話？主格登記消失時，單靠同工作區剩餘的一筆無法辨認主格。
3. 閒置時的 `/model X` 在收件回 200 前，是否沿用基準版的收件通知？這決定了驗證中重開時，Joey 能否至少看到指令已收到。
4. 全隊的預設 `scope=session` 是否仍承諾保留同機新 session 的原模型預設？基準版會還原，待審版會留下 CLI 寫入的模型。

不能出版
