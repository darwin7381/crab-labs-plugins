| 嚴重度 | 項目與判定 | 檔案與行 | 一句話 |
| --- | --- | --- | --- |
| 阻擋出版 | 換版接手，r3 原例修好，中間版仍會換模 | [model-reconciler.ts:121](../plugins/telegram-http/model-reconciler.ts#L121)、[package.json:3](../plugins/telegram-http/package.json#L3) | 接手 `5480149` 寫的待辦時，沒有新 TG 指令，同一個原生 Claude 行程仍從 Sonnet 4.6 換成 Opus 4.6。 |
| 阻擋出版 | 主 pane，r3 缺欄位例修好，空白路徑仍會按錯格 | [onsen-status.ts:1246](../plugins/telegram-http/onsen-status.ts#L1246) | 原主登記的 `cwd` 只有三個空格時，連接器把另一格當主格，`/clear` 清掉了該格的草稿。 |
| 阻擋出版 | 主 pane，完整登記與 lanes 紀錄相衝 | [onsen-status.ts:1334](../plugins/telegram-http/onsen-status.ts#L1334)、[server.ts:4358](../plugins/telegram-http/server.ts#L4358) | 重開後的 lanes 紀錄把主 session 配到旁格 PID，兩份完整登記都指明這項矛盾，旁格仍收到 `/clear`。 |
| 阻擋出版 | TG 指令被收掉，沒有結果 | [channel-bot-control.ts:1271](../plugins/telegram-http/channel-bot-control.ts#L1271)、[server.ts:5038](../plugins/telegram-http/server.ts#L5038) | `/model@fixture_bot claude-opus-5-5` 收到 HTTP 200，重送得到 `duplicate`，沒有待辦、按鍵或任何回覆。 |
| 阻擋出版 | TG 等候沒有結案期限 | [model-reconciler.ts:348](../plugins/telegram-http/model-reconciler.ts#L348)、[model-reconciler.ts:480](../plugins/telegram-http/model-reconciler.ts#L480) | 從未取得主 pane、首次送出後畫面持續空白、首次送出後失去主 pane，三例把受控時鐘各推進 24 小時，仍只有一則等待。 |
| 阻擋出版 | 取消換模後仍會重送 | [model-reconciler.ts:352](../plugins/telegram-http/model-reconciler.ts#L352)、[model-reconciler.ts:500](../plugins/telegram-http/model-reconciler.ts#L500) | 原生確認框被外部 Esc 關掉，回到空輸入框約 15 秒後，連接器重送並按 Enter，現場切到 Opus。 |
| 阻擋出版 | 第二次送出成功卻回失敗 | [model-transcript.ts:71](../plugins/telegram-http/model-transcript.ts#L71)、[model-reconciler.ts:435](../plugins/telegram-http/model-reconciler.ts#L435) | 兩次送出只有一次入檔時，配對器先認領給第一次，原生主紀錄已確認 Opus，Joey 卻收到失敗且 override 未寫入。 |
| 阻擋出版 | 舊 Action，r3 長間隔例修好，快速重開仍按到下一題 | [server.ts:2000](../plugins/telegram-http/server.ts#L2000)、[server.ts:3224](../plugins/telegram-http/server.ts#L3224) | 等候主格期間終端按過 Esc，第二題立即沿用相同文字和選項，第一題的 Action 仍選中第二題。 |
| 阻擋出版 | Action 以一幀重畫判定取消或成功 | [server.ts:2079](../plugins/telegram-http/server.ts#L2079)、[startup-picker.ts:246](../plugins/telegram-http/startup-picker.ts#L246) | 同一題重畫可讓未按的 Action 被取消重發，也可讓已按 Enter、選單仍開著的 Action 被回報為 `applied`。 |
| 阻擋出版 | 自己的確認框，r3 延遲一幀修好，局部重畫仍會失權 | [model-reconciler.ts:230](../plugins/telegram-http/model-reconciler.ts#L230)、[screen-status.ts:272](../plugins/telegram-http/screen-status.ts#L272) | 只畫出確認框頁尾，或只缺 No 那一列，就足以讓稍後完整且標記有效的原題失去自動確認。 |
| 阻擋出版 | 換題後仍會按鍵 | [model-reconciler.ts:231](../plugins/telegram-http/model-reconciler.ts#L231)、[model-reconciler.ts:546](../plugins/telegram-http/model-reconciler.ts#L546) | 最後一次讀取見到另一個模型或有草稿的輸入框，舊工作還能向後面的選單送 Esc 或 Enter。 |
| 阻擋出版 | TG 指令缺少發送時間 | [server.ts:639](../plugins/telegram-http/server.ts#L639)、[model-reconciler.ts:258](../plugins/telegram-http/model-reconciler.ts#L258) | 晚交付的較小訊息號沒有 `sent_at`，程式用到件時間取代，撤掉已收到的較新決定。 |
| 阻擋出版 | TG 與 tmux 同秒，無法定序仍送鍵 | [model-reconciler.ts:40](../plugins/telegram-http/model-reconciler.ts#L40)、[model-reconciler.ts:406](../plugins/telegram-http/model-reconciler.ts#L406) | 登記 TG 待辦後 150 毫秒，主紀錄已確認手動切到 Sonnet，連接器仍在輸入冷卻後送出較早的 TG 換模。 |
| 阻擋出版 | 視窗規格，r3 成功判定修好，按鍵仍會選錯 | [switch-picker.ts:28](../plugins/telegram-http/switch-picker.ts#L28)、[switch-picker.ts:43](../plugins/telegram-http/switch-picker.ts#L43) | TG 要求普通 Opus，題目與 Yes 列的視窗不一致，程式仍向標有 1m 的 Yes 列送 Enter。 |
| 阻擋出版 | 連續兩條手動指令 | [model-records.ts:43](../plugins/telegram-http/model-records.ts#L43)、[model-records.ts:52](../plugins/telegram-http/model-records.ts#L52)、[model-reconciler.ts:473](../plugins/telegram-http/model-reconciler.ts#L473) | 同一輪讀到第一條已成功、第二條 stderr 時，第一條的 override 和事實都遺失，Joey 還收到一則偏差通知。 |
| 要修正 | 升級把 r3 已結案指令當成未完成 | [model-reconciler.ts:205](../plugins/telegram-http/model-reconciler.ts#L205) | r3 已寫成功事實、回過成功並移除待辦，r4 仍對同一訊息號要求重送一次。 |
| 觀察 | r3 冷啟動及出版上限選單，符合裁定 | [model-reconciler.ts:149](../plugins/telegram-http/model-reconciler.ts#L149)、[model-reconciler.ts:395](../plugins/telegram-http/model-reconciler.ts#L395)、[server.ts:4627](../plugins/telegram-http/server.ts#L4627) | 歷史手動紀錄不會改寫預填選擇，兩種 lanes 模式在出版當刻都只對上限選單按「停下來等」。 |
| 觀察 | r3 真人確認框及原生延遲，原例修好 | [model-reconciler.ts:219](../plugins/telegram-http/model-reconciler.ts#L219)、[pane-look.ts:118](../plugins/telegram-http/pane-look.ts#L118) | 七種失權原因各測同目標和不同目標，共 14 例沒有 Enter 或 Esc，原生正常及延遲組都確認成功。 |
| 觀察 | r3 同秒文字與按鈕，原例修好 | [model-reconciler.ts:36](../plugins/telegram-http/model-reconciler.ts#L36)、[server.ts:568](../plugins/telegram-http/server.ts#L568) | 有共同訊息號時依序處理，無法比較的按鈕和文字只要求重選一次。 |
| 觀察 | r3 舊指令遲到、手動等待，原例修好 | [model-transcript.ts:71](../plugins/telegram-http/model-transcript.ts#L71)、[model-reconciler.ts:393](../plugins/telegram-http/model-reconciler.ts#L393) | 無關按鍵不再讓舊送鍵恢復 override，單獨 tmux 指令跨重開等候、成功及 stderr 都維持 TG 靜默。 |
| 觀察 | r3 第二次送出後失去主 pane，修好 | [model-reconciler.ts:348](../plugins/telegram-http/model-reconciler.ts#L348)、[model-reconciler.ts:310](../plugins/telegram-http/model-reconciler.ts#L310) | 第二次送出滿 15 秒後保存一則含 `/restart` 的失敗，重開沿原收據投遞。 |
| 觀察 | r3 寫入中斷，修好 | [model-reconciler.ts:253](../plugins/telegram-http/model-reconciler.ts#L253)、[model-reconciler.ts:286](../plugins/telegram-http/model-reconciler.ts#L286)、[model-reconciler.ts:176](../plugins/telegram-http/model-reconciler.ts#L176) | 在待辦或 manifest 第一次 rename 後殺掉程序，兩個切點重開及重送同 ID 都只執行一次。 |
| **出版判定** | | | **不能出版** |

## 出版當刻

複審對象是 `origin/chiron/model-switch` 的 `f59747a`。逐項重跑 `review-model-switch-r3.md` 的十列紀錄，並比對 `9cf4754..f59747a` 的 13 個提交、17 個變更檔。以下「鍵」記錄連接器實際送出的指令或確認鍵。「事實」指 usage-wall 目錄的模型事實檔。daemon 的 TG 投遞以本機 Onsen 替身的收據核對。原生 TUI 組在連接器的通知出口計數。

讓原生 Claude Code 2.1.322 先完成一個 Sonnet 4.6 回合。分別用兩個舊提交的寫入程式建立 TG 訊息 `77001` 的 Opus 待辦，確認送出次數是 0，再讓 r4 接手同一份狀態和同一個仍在跑的 TUI。接手後全程沒有再送 TG 指令。

| 寫待辦的版本 | 接手後的連接器按鍵 | 主 transcript 與通知 |
| --- | --- | --- |
| `9cf4754`，待辦沒有 writerVersion | 0 | 仍是 Sonnet，0 份新事實，跨兩次啟動只收到 1 則請重送。舊程式已把 Opus 寫在 manifest 的 override。 |
| `5480149`，待辦寫 1.59.14 | `/model claude-opus-4-6`、Enter | 同一行程的主紀錄出現配對的 Opus 成功輸出，寫 1 份 `tg-model` 事實並回 1 則成功。 |

r4 取套件版本當寫入者身分，`5480149` 到 `f59747a` 的值都是 1.59.14。重開時，連接器會把兩版留下的待辦都當成本版工作恢復。部署負責人有沒有發過這些中間版不確定。另讓 r3 完成訊息 `8111`，核對事實檔、測試通知接收端的成功結果，以及已清空的待辦。升級後 r4 讀到 manifest ID、缺少 r4 的 `settledId`，又對 8111 回「請重新送」。驗收應分別餵入舊版待辦、舊版已結案及本版中斷三種狀態。[寫入者版本來源](../plugins/telegram-http/model-reconciler.ts#L2) · [升級通知](../plugins/telegram-http/model-reconciler.ts#L197)

更早的 `716f657` 也用實際舊寫入程式建立待辦。兩個本機 daemon 案例都在**啟動前**就把上限選單停在第 2 列。lanes 開、關各收到一次 Up、一次 Enter，選到第 1 列「停下來等」。每種模式跨兩次啟動合計 1 則請重送、0 條換模指令，主 transcript 逐位元相同。單獨以歷史手動選回登記、舊自動校正、預填 override 連續冷啟動，都是 0 鍵，偏差只通知 1 次。舊 `[1m]` override 會正規化為基礎模型，等於登記時會清掉。[讀取舊設定](../plugins/telegram-http/model-reconciler.ts#L147) · [lanes 上限按鍵](../plugins/telegram-http/server.ts#L4409) · [連接器上限按鍵](../plugins/telegram-http/server.ts#L4622)

## 主 pane 與選單

1. **同一條 `/clear`，兩格都還活著。** 私有 tmux 的主格和旁格各有一份登記，旁格有未送出的草稿。兩份完整且沒有唯一主格時 HTTP 409，刪掉原主的 `kind` 再試也是 409，兩格都保留了各自原有內容，合計 1 則等待。把原主的 `cwd` 改成三個空格，下一次交付變成 HTTP 200，主格內容未動，旁格草稿被清掉並出現 `/clear`。程式先以非空字串認定工作區不同，跳過後面的 `trim()`。舊 pull 在原主恢復唯一後送回原格的對照組也通過。[辨認其他工作區](../plugins/telegram-http/onsen-status.ts#L1246) · [舊 pull 對照](../plugins/telegram-http/onsen-connector-seg2-daemon.test.ts#L343)
2. **兩份完整登記和一筆過期的 lanes 主線紀錄。** 登記把主 session 配到主格 PID、另一 session 配到旁格 PID。用 lanes 的 Journal 寫入舊的主線紀錄，內容仍是主 session 加旁格 PID，再啟動 daemon。實際交付 `/clear` 得到 200 及 `handled_here=true`，旁格草稿被清掉。拿掉 hook 單測同一批登記會選主格，讓旁格登記缺 `kind` 也確實會停。完整資料已明示衝突時，現在只查 hook 的 PID 還活著就放行。正式機有沒有這種過期組合不確定。[hook 與候選的判斷順序](../plugins/telegram-http/onsen-status.ts#L1332) · [主格綁定](../plugins/telegram-http/server.ts#L4360)
3. **第一題和第二題用同樣的文字。** 按第一題 Action、讓主格暫時有雙候選。關閉第一題後顯示清楚的 idle 畫面 2.3 秒再開第二題，舊 Action 取消 1 次、兩格都未收鍵。換標題或改綁也能擋住。另一組從私有 tmux 向第一題送 Esc，測試 TUI 記下第一題結束，立即畫出不同 ID、相同標題和選項的第二題。恢復唯一主格後，第二題收到 Down、Enter，第一個 Action 記為 `applied`。兩次讀取的文字相同，沒有證明中間仍是同一次提問。[觀察原題](../plugins/telegram-http/server.ts#L2000) · [同題比對](../plugins/telegram-http/startup-picker.ts#L195)
4. **同一題重畫。** 保留測試 TUI 內的題目 ID，暫時把可見區清空。按鍵前的重畫使原 Action 被取消一次、同題被再問一次，TUI 收鍵 0 次。按鍵後，TUI 收到一次 Enter 並刻意保留該題，短暫留白後原題完整回來。連接器已回 `applied`，TUI 的選定紀錄仍是 0 筆。兩例都保存了題目身分、按鍵與 Action 收據，可區分重畫和真的關題。[取消 Action](../plugins/telegram-http/server.ts#L2074) · [判定按鍵成功](../plugins/telegram-http/startup-picker.ts#L242)

## 換模確認、先後順序與結案

- **r3 的原生延遲例已修好。** 兩組各自跑完相同的 Sonnet 4.6 回合，再送 Opus 4.6。延遲組用私有 PTY 扣住指令整整一個 1 秒讀取週期，確定連接器讀到舊的完整輸入框、送鍵標記仍在才放行。兩組都只送 1 次指令、1 次 Enter，各有 1 組配對的本機指令及成功輸出、1 份事實、1 則成功，登記仍是 Sonnet。另重播 stderr、真人按鍵、送出失敗、改綁、重啟、已見原題後回到完整空輸入框，以及外部送鍵消耗標記。七種情況各測同目標和不同目標，14 例的確認鍵都是 0。[觀察確認權](../plugins/telegram-http/model-reconciler.ts#L219) · [tmux 送鍵標記](../plugins/telegram-http/pane-look.ts#L118)
- **外部明確取消後，原生 TUI 還會被換模。** 看見正確 Opus 確認框後，從另一個 tmux 用戶端送一次 Esc。確認框關掉、送鍵標記清空、畫面回到空輸入框，主紀錄仍是 Sonnet。連接器約 15 秒後重送並按 Enter。原生主 transcript 只有一條 `/model` 及一筆 `Set model to Opus 4.6`。待辦已送兩次，第一筆送鍵有 `seen`、第二筆沒有，連接器最後回一則未確認，0 份事實、0 筆 override。受控時鐘另重現純重試的配對錯誤，無需外部 Esc，只要第一送未入檔、第二送才有成功輸出即可。[空輸入框重試](../plugins/telegram-http/model-reconciler.ts#L500) · [先配對第一筆同目標送鍵](../plugins/telegram-http/model-transcript.ts#L71) · [以本次送出時間認領](../plugins/telegram-http/model-transcript.ts#L29)
- **重畫和換題的判斷仍有兩個方向的錯誤。** 送出後插入一幀只有頁尾的畫面，或一幀只有 Yes、還沒畫 No 的原題，標記與 transcript 都沒變，完整題目回來仍是 0 次 Enter，之後回未確認。反過來，在最後送鍵檢查把 Opus 題換成 Sonnet 題，下次讀到 Sonnet 就按了 Esc。把中間畫面改成有草稿的完整輸入框，再顯示同名 Opus 題，後一題會收到 Enter。另讓題目寫 Opus、Yes 寫 Sonnet，解析出的目標是空值，程式也按 Esc。[撤銷條件](../plugins/telegram-http/model-reconciler.ts#L228) · [最後讀取與按鍵](../plugins/telegram-http/model-reconciler.ts#L538)
- **普通視窗與 1m。** r3 的反例用同一基礎模型重跑，在送出前和送出後各追加一筆沒寫視窗規格的 API 紀錄，成功通知均為 0。追加帶 `[1m]` 的當次證據才成功。TG、tmux 各以完整 ID 和別名選回登記，四例都清除 override。反向測試要求普通 Opus，題目寫 Opus 5.5、Yes 列寫 Opus 5.5 (1m context)，實際送了 Enter。後來的 1m 輸出未通過證據檢查，最後回失敗。送鍵前同樣需要核對視窗規格。[當次成功證據](../plugins/telegram-http/model-reconciler.ts#L435) · [按鍵時的視窗比對](../plugins/telegram-http/switch-picker.ts#L25)
- **同秒與遲交付。** 兩條同秒文字用長整數 Onsen ID 排序，重開後重播較小 ID 不會蓋回。按鈕在該秒第 850 毫秒、文字只有整秒時，有共同數字 ID 就以 ID 排，先前工作有被取代的失敗結果。沒共同順序則兩條均停，重送同 ID 也只收到 1 則重選。沒有可核實按下時間的 Action 也會要求重選。新反例從 HTTP 先交付 10809，再交付沒有 `sent_at` 的舊訊息 10808。兩條都回已受理，只剩 10808 待執行。另一例先登記 TG Opus，150 毫秒後在同秒讀到手動 Sonnet 的成功輸出，該 TG 工作仍在，超過 121 秒後送出 Opus。遇到程式自己判為無法定序的決定也應保留現場。[文字的時間來源](../plugins/telegram-http/server.ts#L639) · [手動決定的排序](../plugins/telegram-http/model-reconciler.ts#L406)
- **晚到的舊送鍵與手動靜默。** 送 Opus 後由主紀錄確認選回登記，重開一小時後才讓舊 Opus 指令與輸出入檔。有人打無關草稿和沒人按鍵兩組都保留空 override，各回 1 則來源衝突。單獨手動指令等候 360 秒、跨重開才成功，保存 `tmux-model` 及 override，TG 0 則。同輪與分輪 stderr 都是 TG 0 則、0 份事實。另在一次輪詢前寫入手動 Opus 成功和下一條錯字的 stderr，主紀錄仍顯示 Opus，連接器只保留最後的 command，漏存第一筆成功並發出偏差通知。[配對已送指令](../plugins/telegram-http/model-transcript.ts#L71) · [同輪 stderr](../plugins/telegram-http/model-records.ts#L52)
- **每條 TG 的結果。** 帶 bot 名的 `/model`，外層辨得出來，內層拿含 `@fixture_bot` 的整個字比對。夾具記錄 200、`handled_here=false`、0 個工作、0 則回覆，原訊息重播為 `duplicate`。普通寫法也有無限等待路徑。真 daemon 受理後首次送出，隨即失去登記。實等 17.5 秒仍只有 1 則等待，狀態是 `attempts=1`。另把未曾取得主格、首次送出後持續空白、首次送出後失去主格三種狀態各推進 24 小時，結果均為等待 1、成功 0、失敗 0。前一種沒有送出時間可啟動期限，後兩種保留第一次的確認權，也到不了第二次送出的期限。[已交付標記](../plugins/telegram-http/server.ts#L5038) · [結案條件](../plugins/telegram-http/model-reconciler.ts#L348)
- **第二次送出與中斷恢復。** 在第二次送出後移除主格和 transcript，15 秒屆滿就停鍵。投遞先回 held，重開後用同一張收據完成，只有 1 則含 `/restart` 的失敗。另一組在真實原子 rename 後立即 SIGKILL 子程序，切點分別是待辦檔與 manifest。兩次均保有原訊息號，重開並重播同 ID，各只送 1 次指令並拿到 1 則成功。殘缺的舊工作只要求重送一次。[保存決定](../plugins/telegram-http/model-reconciler.ts#L165) · [重投既有收據](../plugins/telegram-http/model-reconciler.ts#L306)

## 在這個環境跑過的

Linux、Bun 1.4.2、tmux 3.6。依 lockfile 離線安裝 99 個套件。測試用拋棄式 HOME、私有 tmux 和 `127.0.0.1` 替身。初跑遇到私有 tmux socket 路徑過長及測試父程序未回收子行程，縮短 socket 路徑並修正回收後已重跑。下表各組採最後一次完整執行的數字。複審用例通過表示重現所記行為，包含出版阻擋項目。

| 範圍 | 檔數 | 通過 | 失敗 | 跳過 | 斷言 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 分支內換模、transcript、pane 綁定、啟動選單 | 5 | 89 | 0 | 0 | 699 |
| 分支內換模 daemon，兩種 lanes 及失敗收據 | 1 | 3 | 0 | 0 | 79 |
| 分支內 TG 指令、舊 pull 雙 daemon、畫面 Action | 2 | 25 | 0 | 0 | 254 |
| 分支內上限選擇與畫面解析 | 2 | 42 | 0 | 3 | 289 |
| 分支內控制、值班員、登記、roamer、take 及 WO-168 | 7 | 87 | 0 | 0 | 455 |
| 分支內 Action、快速畫面輪詢與 take daemon | 3 | 44 | 0 | 0 | 339 |
| **分支內合計** | **20** | **290** | **0** | **3** | **2,115** |
| 複審另寫的狀態、升級及中斷重播 | 1 | 42 | 0 | 0 | 224 |
| 複審另寫的本機指令與 pane、畫面 Action、出版及斷線 daemon | 3 | 12 | 0 | 0 | 86 |
| **獨立重現合計** | **4** | **54** | **0** | **0** | **310** |

原生 Claude Code 2.1.322 另跑 5 組。每組在私有 tmux 使用 `--bare`，由本版的 ModelReconciler 讀真實畫面、驅動 tmux、讀原生 JSONL。本機模型 API 共收到 9 次請求。

| 原生情境 | 本機 API 請求 | 連接器送出的換模指令／確認 Enter | 最終主紀錄 | 終結通知 |
| --- | ---: | ---: | --- | --- |
| 正常切換 | 2 | 1／1 | Opus 4.6 | 成功 1 |
| 延後一個實際讀取週期 | 2 | 1／1 | Opus 4.6 | 成功 1 |
| 接手 r3 待辦 | 1 | 0／0 | Sonnet 4.6 | 請重送 1 |
| 接手 `5480149` 待辦 | 2 | 1／1 | Opus 4.6 | 成功 1，出版當刻執行了舊待辦 |
| 外部 Esc 取消第一次確認 | 2 | 2／1 | Opus 4.6 | 失敗 1，與主紀錄不符 |

## 在這個環境跑不了的

- 本機原生 Claude Code 只有 2.1.201、2.1.281、2.1.322。2.1.332 的原生重畫時序、登記檔寫入中間態不確定。該版上限和確認畫面使用 daemon 重播。[2.1.332 畫面夾具](../plugins/telegram-http/model-switch-daemon.test.ts#L14)
- 畫面解析跳過 3 例，缺 Chiron 的 `screen-eval/labels.json`、`jev_screen.py` 與 `regions-v*.json`。完整舊 pull 專檔會建立及開啟禁用的 `mesh-credential`，因此以雙 daemon 的原入口、ACK 與實際按鍵核對。[外部畫面測資](../plugins/telegram-http/screen-status.test.ts#L103) · [舊 pull 專檔](../plugins/telegram-http/onsen-pull-daemon.test.ts#L105)
- 正式成員是否帶有中間版待辦、矛盾登記或既有成功收據，以及真正的 Telegram 收件結果不確定。本輪依委託沒有連正式機或測試台。

## 要負責人定的問題

1. TG 從未取得主格、或只送過一次就持續失聯時，最晚多久應結束工作並通知 Joey 核對後重選？兩次送出後的 15 秒期限已有實測。
2. 是否曾把 `5480149` 起共用 1.59.14 的中間版交給任何成員使用？若有，哪些成員在出版前需要辨認這批舊待辦？

不能出版
