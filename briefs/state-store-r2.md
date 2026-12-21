# state-store 第二輪（同一分支 `state-store`，接在 3ac6b561 後面）

第一輪的回報我讀過了。等價 0 差異、開機 49.6 ms 都收下。這一輪只做兩件事。

## 1. 換版時停機要短：先搬大部分，換版時只補尾巴

**現況**：`import` 要求來源檔在搬的過程中不變，所以要先停 daemon 才能搬。

**問題**：三明治大師 32 萬 KB 的紀錄，工作站搬要 34.5 秒，正式機是 Mac mini，負載常常很高，會更久。這段時間交易台 agent 收不到訊息。

**要的**：
- `bun lanes-store.ts import <state.jsonl> <state.db>` 可以在 daemon 還在寫的時候跑
  - 讀到開始時的檔尾就停
  - 記下來源檔的 dev/ino、讀到的位移，和位移前最後一段（例如 64 KiB）的雜湊
  - 產生的 db 先不發布，例如放 `state.db.pending`
- 新增 `bun lanes-store.ts catch-up <state.jsonl> <state.db>`：daemon 停了以後跑
  - 確認同一個檔（dev/ino 相同、大小 ≥ 位移、那段雜湊相同）
  - 只套位移之後的行，再照現在的方式 checkpoint、發布、把來源改名 `.imported`
  - 對不上（檔換了、被截短、雜湊不同）就拒絕並說明，不准猜，不准從頭靜靜重搬
- 開機時看到只有 pending 沒有正式 db：不准當成已搬好。照現在的規則處理 state.jsonl，並在 log 寫清楚

**證明**：
- 用私人複本模擬：一邊搬、一邊持續往複本 append（用複本後段的真實行），停寫之後 catch-up
- 結果跟「一次停機全搬」逐列比對要 0 差異
- 報 catch-up 的時間，例如尾巴 1 萬行要幾秒
- 補測試：搬的中途來源被輪替、截短、雜湊不同，三種都要拒絕

## 2. 用正式機的 Bun 版本重跑

**現況**：第一輪的數字是 Bun 1.4.2 量的，正式機是 **Bun 1.3.11**。

**要的**：
- 在工作站另外放一份官方 1.3.11（`~/.bun-versions/1.3.11/`），不要動 `~/.bun/bin/bun`
- 用它重跑：
  - 相關測試檔（lanes-store、搬家、跨版本升級、onsen-take-daemon、lanes 相關）
  - 開機 cold／warm、寫入、搬家時間
- 跟 1.4.2 的數字並列。1.3.11 上有不同的結果要查清楚

## 規矩（同第一輪）
- 只在 `~/codex-dev/state-store` 改，小步 commit，不 push、不併 main
- 只在工作站做，不碰正式機、Mac mini、agent 資料夾，不對任何人或 Onsen 送東西，不讀或印憑證
- `~/codex-dev/leak/state.jsonl` 只印計數、時間、大小

## 回報（最後一則）
- commit 清單
- 一邊搬一邊寫的比對結果，和 catch-up 時間
- 三種拒絕情況的測試
- 1.3.11 對 1.4.2 的測試數字和效能數字
- 做不到的
