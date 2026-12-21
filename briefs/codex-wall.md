# 任務：codex-runner 撞到用量上限後，換帳號或額度恢復就要自己接著跑（比照 Claude 主線的做法）

## 一手證據（Mac mini，KOT Astra 的 runner，12-20／12-21）
- 12-20 23:31Z 撞上限，runner 在 state 記 `walled_until=2026-12-27T00:41:00Z`。Codex 的訊息是：
  > You've hit your usage limit … try again at Dec 27th, 2026 8:41 AM
- 之後每次重開都只印 `the account's usage limit: nothing starts or is taken until 2026-12-27T00:41:00.000Z`，然後等到那個時間（`codex-runner.ts` 約 1046 行的 `later(...)`、1865 行的 `walled()`）
- 12-21 05:47Z，Joey 在額度站把三台的 Codex 都換成另一個帳號，那個帳號週用量 6%
  - runner 的 Codex home 裡，`auth.json` 是 symlink 到 `~/.codex/auth.json`，所以換的就是它在用的登入
  - 但 runner 沒有任何反應
  - Joey 13:50 台北傳訊息問「早就恢復額度了，你為何還沒出現？」；釘選的「🔴 撞上限（重置 12/27 …）」也還掛著
- 05:52Z 有人手動清掉 `walled_until`、重開 runner，才恢復

## Claude 主線（telegram-http daemon）的做法，給你對照
在 `usage-wall.ts` 和 `lanes-main.ts` 找：
- 撞上限期間，新的一件事就是一次試探（「any new item is a probe」）
- 試探成功就解除（`probe_retry`）
- 換帳號後另外試一次（`probe_after_switch`）
- 進入和解除都有通知與釘選

## 要做的（codex-runner）
1. **登入換了就重試**
   - 撞上限時記下登入檔的身分：只看 `auth.json` 實際檔案的 inode、mtime、大小，**不讀內容**（runner 的規矩是不讀登入檔）
   - 之後每次 pump，或每 30 秒看一次：身分變了，就清掉等待，馬上放一件工作出去當試探
2. **新訊息就是試探**
   - 撞上限期間，人送來的訊息和 Call 先試跑一次（同一時間最多一件試探）
   - 又撞上限：照原規則回到等待（有 WALL_FORWARD 就照原本轉送），試探這件不算失敗
   - 沒撞上限：解除等待，排隊的照常開始
3. **定時試探**
   - 撞上限期間，每隔一段時間試一次（預設 30 分鐘，用環境變數調），不要一等就好幾天
   - 等到 Codex 給的時間，也一樣會試
4. **釘選和通知**
   - 解除時撤掉或更新「撞上限」的釘選
   - 寄一則「恢復了」的通知，跟 Claude 那邊一樣只發一次
   - 先找現在的釘選是誰發的、怎麼撤
5. **測試**（先寫會失敗的）
   - 登入檔換了 → 解除並試探
   - 試探又撞上限 → 回到等待、工作不算失敗
   - 新訊息當試探
   - 定時試探
   - 重開後 state 裡有舊的等待：也要照上面的規則試，不是死等
6. 更新 `codex-runner` 的 README 和 CHANGELOG 項目（不打版號）

## 分支
- 在 `~/codex-dev/crab-labs-plugins` 從 `origin/main` 開 `codex-wall-switch`（用 git worktree 開在 `~/codex-dev/codex-wall-switch`），小步 commit，不 push、不併 main

## 規矩
- 只在工作站做；不碰正式機、Mac mini、agent 資料夾；不對任何人或 Onsen 送東西；不讀不印憑證
- 測試一律用：

```
T=$(mktemp -d /tmp/rel-XXXX)
trap 'rm -r "$T"' EXIT
TMPDIR=$T CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun-versions/1.3.11/bun test …
```

  跑完要清掉
- codex-runner 相關測試加上 telegram-http 全套

## 回報（最後一則，繁體中文）
- 改法
- 怎麼判斷「登入換了」
- commit
- 測試數字
