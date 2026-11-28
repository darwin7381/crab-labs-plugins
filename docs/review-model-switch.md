**`716f657` 不能出版。** 舊 pull 仍能把按鍵送進另一格 pane，也會無聲略過同秒的後一次換模。[跳到本次複審](#review-716f657)

| 嚴重度 | 何時發生 | 影響 |
| --- | --- | --- |
| 會影響正式環境 | 首次換版，主對話有模型紀錄，現場與登記不同 | 可能無人下令就打 `/model` 換回登記。兩次未確認還會進入重開流程。 |
| 會影響正式環境 | 人正在主 pane 打字，或普通選單開在主 pane、焦點在另一個 split | 草稿會被清掉或連同指令送出。普通選單的 Enter 可以送到別的 pane。 |
| 要改才能出版 | 確認框沒寫模型、寫了不同日期的快照，或其他問題也有相似的 Yes 列 | 連接器可能按 Enter 或 Escape。usage-wall 甚至可能寫入 transcript 沒有證實的快照日期。 |
| 要改才能出版 | 手動指令缺少成功輸出，或已撤回的連接器指令延遲入檔 | 前者能讓換模永遠等下去且沒有通知，後者能復活剛刪掉的 override。 |
| 要改才能出版 | 重開失敗，或 Telegram bridge 明確回報投遞失敗 | Joey 可能看到「監控已重開」，也可能收不到已確認的結果。 |
| 之後再做 | 登記用完整 ID，選回時用同一模型家族的別名 | 現行按選擇字串決定是否刪除 override。別名會繼續影響下次啟動。 |
| 只是觀察 | 全隊繼續用舊 pull | 收件和 ACK 仍走原路。換模、收上限選單和普通選單的 pane 變更已經生效。 |

**`cda767a` 不能出版。** 首次上線無人操作的 agent 就可能被換模。即使先替所有成員填好 override，確認框、真人輸入和等待通知仍有可重現的問題。

審查範圍是 `6c1ee38..cda767a` 的 20 個提交、30 個檔案。本機 `origin/main` 已前進一個版本提交到 `f21aee2`。以下行號屬於 `cda767a`。分支外的設計檔在 runner 上不可讀，行為依 Joey 的要求、分支內設計筆記及提交訊息核對。[分支設計筆記](../plugins/telegram-http/docs/claude-tui-control-slash-quirks.md)

## 1. 第一次出版

固定連接器有 `CHANNEL_BOT_TMUX_SESSION` 就每秒執行一次比對。新安裝從主 transcript 開頭讀起，沒有記下「接手」的位置。只要有登記或 override、已讀到主對話的模型，且與 `model_override ?? model` 不符，就會建一筆偏差修正工作。它會等回合結束，連續看到可輸入的 prompt 後才送鍵。尚未辨識主對話、還沒讀完或只有狀態列時，偏差本身不會觸發換模。[啟動條件](../plugins/telegram-http/server.ts#L4467) · [每秒比對](../plugins/telegram-http/channel-bot-control.ts#L559) · [手動指令判定](../plugins/telegram-http/model-reconciler.ts#L221) · [建立偏差修正](../plugins/telegram-http/model-reconciler.ts#L266)

以下四種冷啟動都用同一組登記與現場模型重播。登記是 Fable 5.2，現場是 Opus 5.5。

| 啟動前的資料 | 本機實際結果 |
| --- | --- |
| 沒有 override，只有舊的 Opus 主對話呼叫 | 第 3 次輪詢已送出 `/model claude-fable-5-2`。 |
| 沒有 override，有手動 `/model` 與匹配輸出，指令時間比登記檔 mtime 新 | 收編 Opus 為 override，0 次按鍵、1 則 tmux 切換通知。 |
| 同一種手動紀錄，後來有人碰過登記檔 | 手動選擇失去優先權，第 3 次輪詢已送出換回 Fable 的指令。只改其他欄位也會更新 mtime。 |
| 預填 Opus override，主紀錄也是 Opus | 6 次輪詢，0 次按鍵、0 則通知、0 份新事實檔。預填的三隻在這個條件下可保留現場。預填值與現場不合就會修回預填值。 |

**最小改法**是替自動偏差修正加一個可持續的啟用開關，第一版預設關閉。只擋建立或續跑 `source === 'drift'` 的工作，保留明確的 Telegram 選擇、已證實的 tmux 選擇和上限選單處理。先逐隻比對已綁定主對話的 transcript，確認要保留的差異才補 override，再逐隻開啟偏差修正。證據不足的成員繼續觀察。開關須能跨 daemon 重開。只略過第一輪，下一秒還是會換。盤點本身不應製造「剛換模」的 usage-wall 時間戳。

## 2. 按鍵會落在哪裡

- **有人打字。** `modelPane` 看得到 prompt 就可能判為 idle，執行者沒有採用狀態紀錄的 `input_typed` 或 tmux 最近的真人按鍵。拋棄式 PTY 中，第一段草稿被 `C-u` 清掉。在 100 ms 後的複查前重新打字，實際送出了整行 `new-typing/model claude-opus-5-5`。有狀態紀錄時，主線已在回合中的訊號也只在紀錄判為 busy 時傳下去。應讓進行中的回合、正在輸入及最後複查出現的新草稿阻止送鍵，保留工作到真正空閒。[判斷 idle](../plugins/telegram-http/model-reconciler.ts#L12) · [組合回合與 pane 狀態](../plugins/telegram-http/server.ts#L4474) · [清稿與送出](../plugins/telegram-http/channel-bot-control.ts#L535) · [已有的真人活動判定](../plugins/telegram-http/duty-officer.ts#L957)
- **確認框。** 2.1.332 的快取對話版型在 Yes 列明寫正確模型且游標選 Yes 時會按 Enter。一般的另一個模型會收到 Escape。但 `!label` 也算符合，`sameModel` 會去掉雙方快照日期，單靠 `Yes, switch to …` 又能把其他問題判成模型選單。本機測到無模型名的 Yes、明寫另一日期、另一問題但同名的 Yes 都收到 Enter。另一問題寫不同目的地則收到 Escape。人已開了模型確認框時，新 Telegram 工作甚至會在送出自己的指令前先按 Escape。待辦期間，廣義的 Yes／No 還可能讓 watchdog 把不相干的選單讓出去。應由問題、兩個選項、游標、目標及本次已送出的指令共同判定所有權。歸屬不明時保留選單並回報。指定日期時，明確不同的日期必須拒絕。只有家族顯示名時，應等主對話給出確切的 API ID 才發布該日期。[辨識問題與目標](../plugins/telegram-http/switch-picker.ts#L12) · [實際選鍵](../plugins/telegram-http/model-reconciler.ts#L309) · [watchdog 讓出選單](../plugins/telegram-http/channel-bot-control.ts#L564) · [輸出轉成事實的模型 ID](../plugins/telegram-http/model-records.ts#L43)
- **切換 split。** 固定連接器的換模和上限路徑會核對登記的 PID、session、`%pane_id`。這次也把一般讀畫面的 `ownPaneReader` 改成優先讀主 pane，但普通選單 Action 還拿 session 名呼叫 `send-keys`。用同一個選單 driver 接主 pane 讀取器，主選單在 `%0`，焦點在 `%1`，結果 `%1` 的草稿被 Enter 送出，`%0` 的選單仍開著，driver 回 `stuck`。修法是讓一般選單的讀取、重驗、方向鍵與 Enter 都使用同一個已確認的 pane ID。值班員與其他共用讀取器的按鍵路徑也要成對核對。[共用讀取器](../plugins/telegram-http/server.ts#L3094) · [普通 Action 的驅動目標](../plugins/telegram-http/server.ts#L1967) · [送鍵的位置](../plugins/telegram-http/startup-picker.ts#L209)
- **上限選單。** 車道開時由 `lanes-wall` 每秒查看，車道關時由 `model-switch` 查看。兩者都只選完整的「Stop and wait for limit to reset」選項，會在 Enter 前重讀已綁定的 pane 與選項。若 CLI 改了文案、沒有被認出的被動選項，或按後持續卡住，現在會再檢查。舊版車道會重新把選項交給 Joey。沒有換模待辦時，這個變化可能讓人不知道主線正停在上限選單。[車道啟動](../plugins/telegram-http/lanes.ts#L342) · [缺少選項與重試](../plugins/telegram-http/lanes.ts#L4007) · [車道關閉時的執行者](../plugins/telegram-http/server.ts#L4489) · [Enter 前複查](../plugins/telegram-http/startup-picker.ts#L217)

## 3. 驗證、重開與通知

狀態列只會加速下一次輪詢，畫面捲回來的舊 `Set model to` 不會單獨宣布成功。主 JSONL 按 session、主執行緒、指令、輸出及檔案位置配對，較新的主呼叫可以推翻舊輸出。確認後以該紀錄的 UTC 時間寫 `~/.claude/usage-wall/<tmux key>.model.json`。已有原模型證據時，重複選擇同一個 API 模型會保留時間戳，同一工作用相同的 Onsen 訊息鍵重試。正常的長回合測試在模擬 35 分鐘後才送指令，每次送出後至少留 15 秒驗證，兩次未確認的測試只請監控重開一次。忙碌或找不到 pane 的即時回條、等待逾 60 秒的提醒，以及最後的成功回報是不同訊息。工作重開前後各可有一次等待提醒。[主紀錄配對](../plugins/telegram-http/model-records.ts#L21) · [讀取位置](../plugins/telegram-http/model-transcript.ts#L36) · [事實、提醒與結果](../plugins/telegram-http/model-reconciler.ts#L172) · [重試與重開](../plugins/telegram-http/model-reconciler.ts#L274)

| 可重現的例外 | Joey 看到什麼 | 最小處置 |
| --- | --- | --- |
| 在 idle 送 Telegram 換模，隨後出現另一條手動 `/model`，輸出缺失或只有 stderr，之後沒有主呼叫。偏差工作尚未送鍵就碰上人工確認框也會提前返回。 | 三個情境各模擬 180 秒，各自都是 0 次送鍵、0 則通知。 | 保留等待，但讓無證據、失敗輸出及無所有權的選單走同一個限次提醒。辨識明確失敗並恢復原待辦。[提前返回](../plugins/telegram-http/model-reconciler.ts#L221) · [未送鍵的確認框](../plugins/telegram-http/model-reconciler.ts#L309) |
| 連接器已送 Opus，使用者選「回到登記」且 Fable 已確認，31 秒後舊 Opus 指令與結果才寫入 transcript。 | 剛刪的 override 又成了 Opus，第二個工作還發出 tmux 成功通知，事實的來源變成 `tmux-model`。 | 保留被取代指令的 session、位置及決策順序。只靠 30 秒期限不足以判定是誰下令。來源無法區分時，維持較新的明確選擇並提示。[送出紀錄的期限](../plugins/telegram-http/model-transcript.ts#L27) · [判定來源](../plugins/telegram-http/model-transcript.ts#L64) |
| 請求重開時，先寫下重開時間，再呼叫 wrapper。呼叫失敗後，同一主程序稍後寫入目標模型。 | 實測重開失敗 1 次、新 PID 0 個，成功訊息仍說「監控已重開」。既有 restart 路徑還會先關整個 tmux session，之後才查 wrapper。 | 重開前確認存在可接手的監控。把「已請求」與「新主程序已確認」分開記錄。只有確認新 PID／世代才宣告重開成功。[重開狀態](../plugins/telegram-http/model-reconciler.ts#L290) · [成功措辭](../plugins/telegram-http/model-reconciler.ts#L259) · [關閉 session 的順序](../plugins/telegram-http/channel-bot-control.ts#L1439) |
| Onsen 接受結果，但 bridge 回 `delivery.state=failed`。 | 事實已寫，Onsen 留有 1 則。舊 pull 的 Telegram 使用者可能收不到。實測 `held=true`，工作已清除。 | 將待投遞的結果與換模工作分開保存，依原訊息 ID 追蹤投遞或告警。保留同一冪等鍵，避免補送時重複通知。[bridge 回報](../plugins/telegram-http/onsen-connector.ts#L200) · [忽略 held 的通知端](../plugins/telegram-http/server.ts#L4495) |

## 4. 還在舊 pull 的成員

- **收件仍走舊 pull，固定連接器會立即採用新控制。** `ONSEN_TAKE`、舊 `GET /inbox`、去重與 ACK 的判斷在這個差異中沒有改動。換模執行者的條件是固定連接器加上自己的 tmux session，與 take 開關無關。本機把舊 inbox daemon 和固定連接器串起來，未設 `ONSEN_TAKE`，一條 `/model` 經舊入口交付一次、ACK 到 1，override 已寫入。相同條件下，即使沒有人下指令，第 1 節的偏差修正、每秒看上限選單和選單所有權心跳也會啟用。[連接器條件](../plugins/telegram-http/server.ts#L154) · [舊 pull 與 ACK](../plugins/telegram-http/onsen-inbox.ts#L270) · [換模啟動條件](../plugins/telegram-http/server.ts#L4467)
- **登記、重開與全域預設。** Telegram 先保存選擇，手動 tmux 選擇等主 transcript 確認才保存。選回完全相同的登記 ID，或點按鈕、單獨傳「回到登記」，都按請求當下的登記刪除 override。普通讀寫會保留 `model` 與其他欄位。並行人手編輯仍有最後一次文字比對到 rename 之間的競態。固定連接器也會嘗試還原送出前的全域模型，先前固定成員可用的 `CHANNEL_BOT_MODEL_SCOPE=global` 不再控制這條路徑。個人 roamer 的 `/model` 改讀選定 session 的 transcript，仍使用自己的逾時和 scope 設定。[寫入選擇](../plugins/telegram-http/model-reconciler.ts#L114) · [比對與 rename](../plugins/telegram-http/atomic-json.ts#L30) · [固定連接器還原全域值](../plugins/telegram-http/channel-bot-control.ts#L550) · [roamer 驗證](../plugins/telegram-http/channel-bot-control.ts#L724)
- **監控程式是出版相依項。** 這 20 個提交只在文件指定啟動運算式 `.model_override // .model // empty`。若機器上的 wrapper 仍只讀 `model`，重開可能又用登記等級啟動。已經請過重開的工作只等證據並提醒一次，Joey 卻已被告知「重開也照 override」。分支的外掛版號仍是 1.59.14，本機較新的 main 已是 1.59.15。正式出版要從整合後的版本安排。[監控啟動約定](../plugins/telegram-http/docs/claude-tui-control-slash-quirks.md#L32) · [重開後等待](../plugins/telegram-http/model-reconciler.ts#L278) · [外掛版號](../plugins/telegram-http/.claude-plugin/plugin.json#L4)

## 在這個環境跑過的

使用 Linux、Bun 1.4.2、tmux 3.6。依 lockfile 用本機快取離線安裝 99 個套件。下表是逐檔執行 `bun test ./<名稱>.test.ts` 的最終結果。daemon 使用拋棄式 HOME，本機 HTTP 替身只走 `127.0.0.1`。`onsen-connector-seg2-daemon` 一開始因 Unix socket 路徑過長而無法啟動，縮短 repo 內的測試暫存路徑後 11 例全過。

| 分支內測試 | 檔數 | 通過 | 失敗 | expect 呼叫 |
| --- | ---: | ---: | ---: | ---: |
| `model-reconciler`、`model-switch`、`model-transcript`、`main-pane-binding` | 4 | 53 | 0 | 277 |
| `model-switch-daemon`、`onsen-connector-seg2-daemon` | 2 | 13 | 0 | 158 |
| `channel-bot-control-wo168`、`startup-picker-wo168`、`duty-officer-rearm`、`effort-scope`、`lanes-g16`、`lanes-golive-c8`、`lanes-y-x1` | 7 | 53 | 0 | 295 |
| `onsen-inbox`、`onsen-take`、`screen-status-wo168` | 3 | 72 | 0 | 387 |
| **合計** | **16** | **191** | **0** | **1,117** |

- **車道開、關各 1 次。** 兩個 daemon 案例都先收掉上限選單。畫面已切換、主 transcript 尚未寫入時，0 份事實、0 則成功回報。補上配對紀錄後，各有 1 份 `tg-model` 事實、1 則給測試 owner 的成功回報，Bot API 呼叫 0 次。這兩例用腳本重播 2.1.332 畫面。[daemon 測試](../plugins/telegram-http/model-switch-daemon.test.ts#L47)
- **另用 20 個模擬情境、2 個真 tmux／PTY 情境檢查邊界。** 輸入包含首次啟動前留下的 manifest 和 JSONL、不同的確認選單、失敗輸出、延遲紀錄和 bridge 拒送。兩個 PTY 案例分別重現草稿混送與跨 split 誤按。
- **原生 Claude Code 2.1.322 換模 2 次。** 拋棄式 tmux 內的主對話先透過本機模型 API 替身跑完一個 Sonnet 4.6 回合。第一次手動確認 Opus 4.6，分支讀取器從真正的 JSONL 配到指令及 `Set model to`。第二次讓固定連接器的執行者操作 `%0`，辨識 Opus 4.6 確認框、送鍵並等主 transcript，得到 1 份 `tg-model` 事實與 1 則本機成功回報。
- **舊 pull 雙 daemon 1 次。** 1 次交付、1 次 ACK、1 則等候主 pane 的回條、0 次 Item API 請求、0 次 Bot API 呼叫。該測試刻意沒有主 pane，用來驗證舊入口和 override 寫入。

## 在這個環境跑不了的

- **原生 Claude Code 2.1.332。** 本機可執行檔是 2.1.322，現有本機版本也沒有 2.1.332。依網路限制未下載。2.1.332 的證據來自畫面重播及連接器整合測試。
- **各機器的 supervisor 重開、真實上限與 Joey 的 Telegram 投遞。** 分支提供連接器、監控讀值約定與選單 owner 心跳。runner 沒有各機器部署的 wrapper 或外部選單守衛，無法核對舊守衛是否也會讓出新的 `model-switch` owner。真實額度狀態與正式 bridge 的送達回條也在本次連線範圍外。相關驗證使用本機替身和失敗注入。[選單 owner 心跳](../plugins/telegram-http/lanes.ts#L4040)
- **原版 `onsen-pull-daemon.test.ts` 全套。** 它會自己建立並讀取本次禁止開啟的 `mesh-credential`。舊 pull 已用上面的雙 daemon 案例及 `onsen-inbox` 的 20 個測試覆核。[原測試建立檔案的位置](../plugins/telegram-http/onsen-pull-daemon.test.ts#L105)

## 要負責人定的問題

1. 首批盤點發現「模型可確認、手動來源不可確認」時，誰可核可補 override？在核可之前，建議該成員保持只觀察偏差。
2. 哪些機器的 supervisor 已能依 override 啟動？其餘機器在兩次失敗後，是保留現場、通知人手接管，還是已有能安全重開的替代流程？
3. bridge 回報失敗或上限選單缺少安全選項時，由誰接一則告警？這決定如何讓 Joey 得知卡點，又不重複送成功訊息。
4. `fable` 與登記的完整版本此刻指向同一個模型時，選別名代表長期跟隨家族，還是回到登記？兩者在家族下次升版時才會顯出差異。

<a id="review-716f657"></a>

## 複審（716f657）

**`716f657` 不能出版。** 首次上線遇到無指令、可由主紀錄確認的模型差異，車道開、關都已做到 0 次按鍵、1 則通知。阻擋全隊換版的是可重現的誤按和決定遺失，連舊 pull 已 ACK 的請求也受影響。以下行號屬於 `716f657`，審查範圍是 `cda767a..716f657` 的 9 個提交、24 個檔案。

| 上輪項目（原順序） | 此版狀態 | 複測結果 |
| --- | --- | --- |
| 1．首次上線自動換回 | 自動換回已修。舊資料仍會影響正式環境 | 單純偏差或舊的偏差待辦都只通知，daemon 重開也不重複。若預填的 override 沒有決定時間，較早的 tmux 成功紀錄卻能在首次讀取時刪掉它。 |
| 2．真人草稿與普通選單跨 split | 部分修正，會影響正式環境 | 固定連接器送 `/model` 前會重讀原 pane、檢查草稿及近期真人輸入。主 pane 可辨識、僅焦點移動的案例通過。主 pane 有兩個候選時，普通 `/clear` 仍會清掉焦點 split 的草稿。主 pane 改綁時，舊選單也能按中新問題。 |
| 3．確認框與快照日期 | 目標及日期已修。對話框歸屬要改才能出版 | 自己的確認框須問題、Yes 游標及目標相符才按 Enter。缺名稱或衝突會按 Esc 並回報，其他問題會等。家族顯示名已不能證實指定日期。送過指令之後，人另開的框仍可收到 Enter 或 Esc。 |
| 4．無輸出卡住、舊指令復活 | 部分修正，要改才能出版 | Telegram 待辦第一次受阻會回一次。stderr 會解除等候，延後 31 秒入檔的舊送鍵不會復活已清掉的 override。遺失輸出時，後來真人同值的選擇卻能被當作舊送鍵。單獨的 tmux 指令也能一直沒有回報。 |
| 5．重開與 bridge 投遞失敗 | 重開回報已修。永久投遞失敗仍待接手 | 兩次送出後仍能讀到空閒主 pane 時會報失敗，失去 pane 就可能一直等。明確 `/restart` 先查 supervisor，啟動失敗會保留 session。已接受的結果會保存收據。bridge 持續回 `failed` 時只重查原訊息。 |
| 6．別名選回登記模型 | 一般別名已修。視窗規格留待負責人定義 | Telegram 與 tmux 選擇同一家族別名，確認是登記版本後都會刪 override。解析到另一版本會保留。明確指定同一個完整 ID 加 `[1m]`，兩個入口保存的選擇不同。 |
| 7．全部成員仍走舊 pull | 收件與 ACK 已核對。控制行為隨外掛生效 | 雙 daemon 實測交付 3 條，ACK 到 3，Item API 0 次。偏差通知、等待與停鍵、上限選單、普通 pane 控制和明確重開都在固定連接器執行，不需開 `ONSEN_TAKE`。 |

### 出版前要修的路徑

1. **保住首次接手前已寫好的 override。** 登記 Fable、較早的主 transcript 記有手動選回 Fable 及匹配輸出，再手填 Opus override。冷啟動後實測 0 鍵，override 卻被刪除，寫出一份舊選擇的 `tmux-model` 事實並發 1 則手動切換通知。原因是缺少 `model_decided_at` 時以 0 排序。預填的三隻只有在具備這種衝突紀錄時才受影響。最小修法是首次看到既有、無時間的 override 時保存它及當下的 transcript 位置。其後能證明是較新的明確選擇仍可接管。單純偏差維持只通知。[決定時間](../plugins/telegram-http/model-reconciler.ts#L31) · [採納 tmux 紀錄](../plugins/telegram-http/model-reconciler.ts#L258)
2. **把普通操作綁到當初的 pane 和問題。** 舊 pull 實測同一 session 有兩個合格的登記候選，`/model` 會等，但 `/clear` 將焦點 `%1` 的草稿清掉並送出 `/clear`，`%0` 沒收到輸入。另一例先在已登記的 `%0` 提問「選哪個輸入檔」，改綁 `%2` 後顯示「選哪個輸出檔」，選項文字相同。按舊 Action 的第二項，實際是 `%2` 收到方向鍵和 Enter，原問題仍開著，舊 Action 已標為 `applied`。普通控制應在主身分不明時等待。Action 建立時保存主 session、pane ID、題目與選項，按下時重新核對，換題或換 pane 就關閉舊 Action。狀態頁仍可讀目前畫面。[無主身分時接受畫面](../plugins/telegram-http/server.ts#L3109) · [清稿並送鍵](../plugins/telegram-http/channel-bot-control.ts#L1280) · [Action 儲存及按下時另找 pane](../plugins/telegram-http/server.ts#L1965) · [只用選項產生識別值](../plugins/telegram-http/startup-picker.ts#L176)
3. **辨識這一次的換模確認框。** 重播連接器送出 Opus、主 transcript 收到該指令的 stderr，接著真人在原 pane 開另一個確認框。真人活動保護期間是 0 鍵。框停留超過兩分鐘後，同目標收到 Enter，另一目標收到 Escape，各 1 次。判斷歸屬的條件只有曾送過、原 pane 與原 transcript 相同。stderr、後續真人輸入或已回到 prompt 應使上一次送鍵失去確認權。無法歸屬的框留給人，告知一次。畫面裡捲回的舊 `Set model to` 沒有被當成成功證據。[確認權條件](../plugins/telegram-http/model-reconciler.ts#L149) · [選鍵](../plugins/telegram-http/model-reconciler.ts#L363) · [主紀錄配對](../plugins/telegram-http/model-records.ts#L39)
4. **同秒的兩個選擇，以及沒有按下時間的舊 Action。** 實測兩條不同訊息先選 Opus、再選回 Fable，用同一個 Telegram 秒級時間送入舊 pull。兩條都交付，ACK 到 2，manifest 仍是 Opus，只有第一條的等候通知。另一例先開選單、再用文字選 Opus、最後按舊選單的「回到登記」。當 control 和查回的 Action 都缺 `resolved_at`，程式用開選單時間排序，忽略真正較晚的點按，仍標 `applied`，新增回覆 0 則。同一聊天的同秒決定應以原訊息序號分先後、另以 ID 去重。無從確定點按次序時，保留現場並回報需重選，等確定執行後才標記完成。[Telegram 時間與訊息 ID](../plugins/telegram-http/onsen-client.ts#L259) · [略過相同或較早的時間](../plugins/telegram-http/model-reconciler.ts#L123) · [舊 Action 的時間與回執](../plugins/telegram-http/server.ts#L564)
5. **區分延遲入檔和後來真人輸入。** 連接器送 Opus 但該次指令沒有進 JSONL，Joey 隨後選回登記並由主對話證實。一小時後 daemon 重開，真人輸入同一個 Opus 且有配對的成功輸出，實測只收到偏差通知，override 仍空，沒有這次的事實。未配對的舊送鍵會認領同一路徑、同值的第一條後來指令，沒有結束條件。要同時保住晚到的舊結果與真正的新決定，可記錄送鍵結果及人手接管的界線。仍有兩種解釋時，應把衝突告知 Joey。另測只有人手 `/model`、沒有輸出或下一回合、也沒有 Telegram 待辦，輪詢 360 秒得到 0 則通知。可在該手動指令首次未能確認時保存並發一則等候通知。[舊送鍵認領 JSONL](../plugins/telegram-http/model-transcript.ts#L57) · [手動指令的等待條件](../plugins/telegram-http/model-reconciler.ts#L258)
6. **第二次送出後若主 pane 離線，失敗通知也會卡住。** 先讓一個忙碌回合得到等候通知，結束後讓連接器送出兩次都無確認。隨即移走主 pane，重播 360 秒並重開 daemon 一次，工作仍是 `attempts=2`、沒有停用標記，Joey 只得到最早那句「正在等回合」，失敗通知 0 則。失聯、換 pane 或忙碌會在檢查次數前提早返回。第二次送出後的確認期限應能在 pane 不可讀時結束送鍵、報一次失敗，並保留日後採認主紀錄的能力。[先處理缺 pane](../plugins/telegram-http/model-reconciler.ts#L320) · [只在穩定空閒時檢查次數](../plugins/telegram-http/model-reconciler.ts#L336)

### 通知、重開與舊 pull

- 正常切換在主 transcript 確認後才寫 usage-wall 並回 1 則成功。第一次受阻另有 1 則等候，長回合結束後會繼續。正常空閒路徑兩次未確認後，回覆原文是「兩次送出後仍缺少主對話證據，已停止送鍵並保留現場。」若要依上一輪要求請 Joey 重開，這則回覆應列出 `/restart`。後來有新的主紀錄證實成功，還會回 1 則確認。明確重開的訊息只說已請求、等待主對話回線。supervisor 程序存活及其啟動時採用 override 是兩個各自需要驗證的條件。[通知去重](../plugins/telegram-http/model-reconciler.ts#L183) · [兩次後停鍵](../plugins/telegram-http/model-reconciler.ts#L336) · [重開前檢查](../plugins/telegram-http/channel-bot-control.ts#L1418)
- bridge 短暫滯留時，daemon 重開仍會追原 Onsen ID。模擬永久 `failed` 得到 1 次建立、6 次重查同一 ID、0 次補發。若 bridge 不會自行恢復，此路徑沒有給 Telegram 上的 Joey 另一則可見告警。應以原訊息 ID 交給有能力處理失敗的人，避免重貼成功訊息。[收據重試](../plugins/telegram-http/model-reconciler.ts#L193) · [bridge 失敗回條](../plugins/telegram-http/onsen-connector.ts#L201) · [按原 ID 查詢](../plugins/telegram-http/server.ts#L4531)
- 車道開、關各實測一次上限選單，都只選「停下來等」。依「看到就停」的要求，這條路徑會先於換模的近期真人輸入檢查處理選單。遇到沒有安全選項或按後仍卡住，會讓普通選單交給 owner。人先開的換模確認框也會交給人處理。這些是舊 pull 成員更新外掛當天就有的改變。`/input`、`/clear`、`/resume` 等共用控制也採用新的 pane 選擇。個人 roamer 的換模仍依自身逾時，新增原 pane 與真人活動檢查。[上限處理順序](../plugins/telegram-http/model-reconciler.ts#L242) · [舊 pull 交付](../plugins/telegram-http/server.ts#L5246) · [固定連接器與上限](../plugins/telegram-http/server.ts#L4501) · [人手確認框](../plugins/telegram-http/duty-officer.ts#L1166) · [roamer 送鍵前檢查](../plugins/telegram-http/channel-bot-control.ts#L643)
- 登記 `claude-opus-5-5`，兩個入口都選 `claude-opus-5-5[1m]` 並取得同樣的成功輸出。Telegram 保存帶 `[1m]` 的 override，tmux 清掉 override。下次啟動得到不同參數。若視窗規格是選擇的一部分，兩個入口都應保留它。[手動選擇與別名收尾](../plugins/telegram-http/model-reconciler.ts#L121) · [模型比對](../plugins/telegram-http/model-records.ts#L7)

### 在這個環境跑過的

Linux、Bun 1.4.2、tmux 3.6。依 lockfile 從本機快取離線安裝 99 個套件。以下是本次複審的數字，使用拋棄式 HOME、私有 tmux 與 `127.0.0.1` 替身。

| 分支內測試 | 檔數 | 通過 | 失敗 | 跳過 | expect 呼叫 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 換模狀態機、transcript、主 pane 與重開 | 4 | 64 | 0 | 0 | 403 |
| 換模 daemon、螢幕選單 daemon、連接器指令 daemon | 3 | 21 | 0 | 0 | 254 |
| 控制、選單、值班員、effort、車道、roamer 與通用畫面解析 | 12 | 167 | 0 | 3 | 912 |
| 舊 inbox、take、WO-168 畫面狀態 | 3 | 72 | 0 | 0 | 387 |
| **合計** | **22** | **324** | **0** | **3** | **1,956** |

- **另寫 11 個反例，73 個斷言全部符合所列觀察。** 9 個用受控時間重播，2 個經真正的連接器 Action 處理器，包含跨兩個真 tmux pane 的舊按鈕。這些數字記錄缺陷是否能重現。
- **舊 pull 雙 daemon 1 組。** 真正的 agent-inbox 與固定連接器共交付 3 條指令，2 次 ACK 分別到 2、3。兩條換模只得到 1 則等待，`/clear` 進了焦點 split。Bot API 與 Item API 各 0 次。
- **原生 Claude Code 2.1.322 換模 1 次。** 拋棄式 tmux 的 Sonnet 4.6 先透過本機模型 API 完成回合，再選 Opus 4.6。以分支程式讀取真正的確認框及 JSONL，辨識到 Yes 目標、`Set model to` 和 `claude-opus-4-6`。2.1.332 的畫面則由上述車道開、關兩個 daemon 案例重播。[兩種車道情境](../plugins/telegram-http/model-switch-daemon.test.ts#L51)

### 在這個環境跑不了的

- **原生 Claude Code 2.1.332。** runner 安裝的版本是 2.1.201、2.1.281、2.1.322。指定的連線範圍沒有安裝來源。
- **3 個畫面比對案例，以及原版舊 pull daemon 測試檔。** 前者缺 Chiron 的 `screen-eval`、`jev_screen.py` 與 `regions-v*.json`。後者會讀寫任務禁止的 `mesh-credential`。舊 pull 的入口、交付及 ACK 已由上述雙 daemon 覆核。[外部畫面資料](../plugins/telegram-http/screen-status.test.ts#L101) · [原測試建立該檔的位置](../plugins/telegram-http/onsen-pull-daemon.test.ts#L105)
- **正式機的 wrapper、真實額度與 Joey 的 Telegram 收件。** 需要各機器的服務和正式 bridge，本次只驗證 supervisor 失敗替身、上限畫面重播與本機收據。分支外指定的設計檔在 runner 上不可讀，行為依 Joey 的要求及分支文件核對。[設計與啟動約定](../plugins/telegram-http/docs/claude-tui-control-slash-quirks.md#L21)

### 要負責人定的問題

1. 首批預填 override 與既有手動紀錄衝突時，是否以預填值作為接手起點，只通知 Joey 核對差異？
2. 哪些機器的 supervisor 已依 `model_override // model` 啟動？兩次未確認後由誰決定送 `/restart`？
3. bridge 永久失敗由誰按原 Onsen ID 接手？這會決定 Joey 從哪裡得知結果。
4. `[1m]` 是否屬於重開後也要保留的選擇？這決定何時能把它當成「回到登記」。
