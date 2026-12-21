# Codex runner 既有問題

這份清單保留第三次審查在分支前就能重現的問題，供另一條修復線使用。第四輪沒有改動以下情境的處理方式。混合組中因新功能而加重的部分，另見[第四輪對照](codex-runner-review4.md)。

從 `codex-wall-switch` 根目錄執行 `bash plugins/telegram-http/review4/baseline.sh`。腳本從 Git 取出 `93c31606`，並取出額度工具 `87cfc6b` 與 keeper `b76edfa`。需有同層的 `parity-review3`、`codex-accounts` 和 `jcs-usage-wall`。它使用合成資料，在獨立暫存目錄封鎖 IPv4、IPv6。下列 X 編號對應第三次審查的 `runner.test.ts`，Z 編號對應 `deploy.py`。舊版的進入點與斷言調整可查 [baseline.py](../plugins/telegram-http/review4/baseline.py) 及 [prior.ts](../plugins/telegram-http/review4/prior.ts)。

## P0.b · X04　無 Call 的 pull 訊息切換收件模式後仍會執行

**重現**　在滿載時讓清單回 `409 not_take_member`，以 pull 收一筆沒有 Call ID 的 `person_message`。恢復 take 後才讓出名額。舊版查了清單，查單一 Item 零次，工具仍執行一次。

**建議修法**　記錄所有外來工作的收件模式和代次。放行前如果模式改變，需先取得對應 Item 的新 claim，無法對應就暫停。C4 是另一個問題，第四輪已修正 gate 的授權期限。

## P0.c · X17　同一 Call 的多個 Item 未共用轉送紀錄

**重現**　Call 70 的初始訊息對應 Item 49。讓升級警報 Item 50 的 `wall-forward:50` 已被接受卻遺失回執。舊版回 `not_taken`。換日誌後分別透過 take 和 pull 收回同一 Call，兩路都沒查 Item 50，兩路各執行一次本地工具。測試只確認遠端接受轉送，沒有假定遠端也執行了工具。

**建議修法**　以成員和 Call ID 仲裁，持久化所有關聯 Item、收件人、內容摘要、去重鍵及回執。遇到資訊不全，先查明原轉送結果，再決定是否放行。

## P0.e · X22　取消後的查詢回應仍能啟動工作

**重現**　用 pull 收一筆只有 `msg_id=88` 的 peer Call。延遲 lookup 回應，寫入取消控制檔並處理，使工作成為 `skipped`。放回查詢結果後，舊版仍有一次工具操作。

**建議修法**　取消時持久化取消代次。每次非同步查詢回來後，先檢查代次和工作狀態，再寫入或排程。放行前再查一次。

## P0.f · X29　只有時間逾時的 #dev 工作可在新對話接續

**重現**　給 `#dev` 一段有工具事件、沒有 session ID 或歷史的純逾時紀錄。停用測試中的 Git 操作。舊版又開一支 CLI，沒有帶原 ID，送入接續指令，最後成功。

**建議修法**　把純逾時後的接續改為人工覆核，或要求工具啟用前能確認原對話和既有操作。第四輪另有測試保證同時收到用量拒絕時優先保留為 held。

## P0.g · X05　表單在工作未存妥時仍收到 ACK

**重現**　先寫空日誌，再讓 `state.json.tmp` 變成目錄，送入表單 say 8。舊版 ACK 一次，重啟後工作數為零。

**建議修法**　先持久化表單工作和去重鍵，確認寫入成功才 ACK。寫入失敗保留來源可重取，重啟再對帳。

## P0.g · X27　take 收件在工作建立前中斷，重領時錯報完成

**重現**　擷取已存 `rec.job`、尚未將 Job 加入陣列時的日誌。以它重啟再重領 Item 21。舊版先回 `not_taken`，再回 `completed`，工作和工具執行數都為零。

**建議修法**　將 Item 關聯和 Job 放入同一個原子提交。重領時找不到 Job 要查交付證據或重新建立未開工工作，不能只依已存在的關聯判定完成。

## P1.k · X13　矛盾的普通工作結果仍會被接受

**重現**　Codex 終態回答為 `done`，把 `-o` 尾檔改成 `unrelated`，舊版回報成功並交付尾檔。agy 同一索引先 DONE `pa` 再 ACTIVE `r`，最後 SUCCESS `par`，舊版也判成功。

**建議修法**　以一致的終態和最後回答為必要條件。限制步驟狀態只能向前，遇到衝突就保留證據給人核對。第四輪只隔離新增的用途，這些矛盾結果不能作為試探或補回換帳次數的證明。

## P1.l · Z10　目的 rollout 只有表頭仍通過遷移

**重現**　在來源放入 session metadata 和一筆使用者事件，在目的端放同 ID 的單行 metadata。舊版執行 setup 後目的端仍只有一行，啟動檢查通過。

**建議修法**　確認來源唯一，驗證完整事件序列、最後有效位置和工作目錄。若目的端較短或有分歧，先隔離備份並交給人確認。

## P1.p · Z02　Darwin 已卸載的既有 Claude keeper 不會因重裝而載入

**重現**　以 Darwin 命令替身連跑兩次舊版安裝排程區段，第二次 plist 內容相同。總共只觀察到一次 bootstrap。這是安裝分支測試，沒有執行真正的 launchd。

**建議修法**　在 Claude keeper 的安裝線獨立查詢載入狀態，缺席才 bootstrap，驗證最近一次心跳。第四輪僅處理新增的 Darwin relay 及 Linux 啟用順序。
