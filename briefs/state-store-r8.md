# state-store 第八輪：第四次審查的 10 件，加上 Air 上 2 件。先簡化，再修

第四次審查（只審第六、七輪）在 `briefs/review4-findings.md`，10 件都有重現，請整份讀完。Air 實機（3089e389）的失敗輸出在 `briefs/air-r7-failures.txt`。

## 先看清楚發生了什麼
- 10 件裡，**#1、#4、#5、#8 都是第七輪「交付順序重新設計」帶進來的**：pending_offer、交付意圖、bindGroup 之後才 Claims.bind 那一套。
  - 本來要修的是 review3 #5、#6：外部動作做了、資料庫寫入卻失敗的窄窗口
  - 改完之後，正常情況下就會出現「沒送出卻結案」和「送了兩次」，比原本的窄窗口嚴重
- **#2 是正常運作就會碰到的**：第七輪 #11 讓 `scan()` 的 iterator 跨過 `await`，接著 LaneHistory 提交，原連線就碰到 `SQLITE_BUSY_SNAPSHOT`。第三輪加的「錯誤一律鎖死」把它當成毀損，整支 daemon 的車道永久停用。

## 方向（照這個做；有不同判斷，附證據說明）
1. **交付順序：退回 99b11fe 的順序**（Claims.bind、offer、task check 在 99b11fe 是什麼先後就照什麼）
   - 拿掉第七輪為了 review3 #5、#6 加的交付意圖機制，除非有其他功能依賴它，有的話列出來
   - 理由：第三輪起，任何 SQLite 寫入失敗都會鎖寫、停用車道、警報。那個窄窗口的結果是「停下來、通知人」，不是悄悄錯下去。這比多一套狀態機簡單可靠
   - 把 review3 #5、#6 的情境改寫成測試，證明現在的結果是停用加警報（不是靜默錯誤），並寫進文件當成已知取捨
   - review4 #1、#4、#5、#8 的重現必須全部不再成立
2. **review3 #7 的待補提醒保留**：事件和待補項目同一個交易提交，這是 transactional outbox，正規做法。但要修 review4 #7、#10：
   - `pending_items` 加 event 索引
   - 一筆壞掉的就移到隔離區並警報一次，不准擋住後面的
   - 補寫每次有上限、分批，不准同步卡住 daemon
3. **#2**：
   - 任何 statement 的 iterator 都不准跨過 `await`：先讀完再 await，或分頁
   - `SQLITE_BUSY`／`SQLITE_BUSY_SNAPSHOT` 是可以重試的併發狀況：重開讀交易或重試寫入，**不准當成毀損去鎖死**
   - 鎖死只留給真正的毀損和 I/O 錯誤（malformed、IOERR、FULL、VNODE、NOTADB 等），列出清單
   - 用審查者的重現加測試：同一程序的 LaneHistory 連線在中間提交
4. **#3**：缺口的時間戳解析不了時，一律以提交順序擋住它之前的所有持有證據，不管 prompt。保守為先
5. **#6**：預搬只要提交過來源指紋（`import_progress` 有那一列，不管 offset 是不是 0），就不准刪快照、不准空庫開機。測試照審查者的步驟
6. **#9**：歷史裡剛好 4,000 字的訊息，內文可以不用，但種類和編號要拿來消歧
7. **Air 實機的 2 件**（見 `briefs/air-r7-failures.txt`）：
   - `lanes-evidence.test.ts`：「review3 9 failed first pairing keeps local children and transcript access」在 macOS 失敗
   - `lanes-vnode.test.ts` 在 macOS 失敗：真的 Apple SQLite 碰到 VNODE 的行為跟 Linux 模擬不一樣，看輸出
   - 找出原因並修；如果是測試的假設只在 Linux 成立，就改測試，讓它在兩個平台都驗真正的行為
   - `onsen-take.test.ts` 在 Air 上新舊兩版各有 1 個偶發失敗，不用處理

## 證明
- 每件的紅綠測試
- 第七輪交付意圖相關的程式碼拿掉了多少行，列出來
- 相關測試兩種 WAL 模式全過；全套 1.3.11
- 私人複本 check（今天、2027-06-01）、live-check 0 差異

## 規矩（同前）
- 只在 `~/codex-dev/state-store` 改，小步 commit，不 push、不併 main
- 只在工作站做，不碰正式機、Mac mini、agent 資料夾，不對任何人或 Onsen 送東西，不讀或印憑證
- 私人複本唯讀，原檔不准刪

## 回報（最後一則）
- 逐件：處理方式、測試、commit
- 退回了哪些機制
- 數字
- 做不到的
