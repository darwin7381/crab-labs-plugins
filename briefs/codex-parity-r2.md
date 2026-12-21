# 第二輪：修掉獨立審查的 18 項（4 P0、12 P1、2 P2）

## 審查報告
- `~/codex-dev/parity-review/REVIEW.md`：完整，逐項有位置和修法
- `~/codex-dev/parity-review-last.md`：摘要
- 重現：`~/codex-dev/parity-review/review.sh`、`runner.test.ts`、`keeper.py`、`swap.py`

**每一項都要先把它的重現接進各 repo 自己的測試（先失敗），再修到通過。**

## 我定的設計（照做；有更好的做法要寫出理由）

### P0-4：自動換帳號不再動整台機器的登入
- 比照 Claude：Claude 每隻 agent 用自己的帳號，換帳號只影響那一隻
- 每支 runner 用**自己 Codex home 裡的 `auth.json`**，是實體檔，不再 symlink 到 `~/.codex/auth.json`
- 自動換帳號只換這支 runner 自己的那份：從 `~/.codex-accounts/<email>/auth.json` 原子複製（同目錄暫存檔＋rename），**不碰 `~/.codex/auth.json`，也不碰其他 runner**
  - 複製登入檔到別處是官方允許的
- 換之前，這支 runner 自己不能有工作在跑：先等跑完，或在兩個工作之間換
- 額度站手動換整台的功能保留，但 runner 不再跟著它走
  - 如果要讓額度站也能換某一支 runner，寫成明確的另一個選項
- 不印、不記任何 token。身分只用 email；檔案比對只看中繼資料或雜湊

### P0-1、P1-12：撞上限的工作不能整筆重跑
- 比照 Claude 主線：撞牆時那一輪中斷，解除後**接著同一段對話做**，模型看得到自己做過什麼
- Codex 用 **resume 同一個 session，送一則接續訊息**，大意是「上次撞到用量上限中斷，先檢查已經做過的，不要重做，接著做沒做完的」。**不要再送一次完整原指令**
- agy 有 resume 就同樣處理；沒有就不自動重試，交給主人（照原轉送設定）並說明
- 要判斷那一輪有沒有執行過工具：從 CLI 的事件流看
  - 沒執行過工具：可以照原本重試
  - 執行過，或不確定：只能用上面的接續方式
- 交易類的 Call 不在這裡另做冪等鍵，那是交易台自己的責任。runner 要保證的是**不會無聲地從頭再做一次**

### P0-2、P0-3
- 任何啟動、重試、轉送之前，都要重新確認 claim／租約有效
- 轉送要先寫進磁碟、用固定的去重鍵。結果不明時，不在本機執行，先查清楚

### P2-17：通知的語意
- 每個上限事件**進入一次、解除一次**，以 episode 計
- 暫時解除又撞上，算同一個 episode，不重發
- 實作者原本的測試期待兩次解除，改掉

### P1-5、P1-6、P1-16：不可以拖慢或影響 Claude 成員
- runner 的補送移出 keeper 的全機鎖，總耗時要有上限
- runner 的狀態檔用自己的命名空間，寫入和刪除前核對擁有者
- 舊 keeper 回退時也不能誤認 runner 的檔：寫在部署文件裡，必要時讓 runner 的檔名讓舊 keeper 讀不到

### 其餘 P1、P2
- 照審查報告的修法做

## 分支和 repo
- 跟第一輪一樣：
  - `~/codex-dev/codex-wall-switch`（codex-wall-switch）
  - `~/codex-dev/codex-accounts`（auto-switch）
  - `~/codex-dev/jcs-usage-wall`（codex-runner-wall）
- 小步 commit，不 push、不併 main

## 規矩
- 只在工作站做；不碰正式機、Mac mini、agent 資料夾；不送任何東西；不讀不印憑證
- 測試一律用：

```
T=$(mktemp -d /tmp/rel-XXXX)
trap 'rm -r "$T"' EXIT
TMPDIR=$T CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun-versions/1.3.11/bun test …
```

  跑完要清掉
- 全部 33 個審查重現都要變成各 repo 的測試並通過；另跑 telegram-http 全套、codex-accounts、usage_wall 全部測試

## 回報（最後一則，繁體中文）
- 18 項逐項：修法、commit、對應測試
- 部署順序更新
- 測試數字
