# 任務：Codex／agy 成員碰到額度的每一條路，都要比照 Claude 成員補齊（Joey：「比照補全不要再漏路」）

## 背景
Joey 12-21 TG 10133 原話：
> 他媽的給我把機制比照補全不要再漏路，這幾天第五次了煩不煩

起因：KOT Astra（codex-runner）12-20 撞上限後，runner 死等到 12-27。Joey 05:47Z 把三台換成另一個有額度的 Codex 帳號，它也沒察覺，要人手動清掉等待才恢復。

這不是單一個洞。Claude 成員那邊，額度相關有一整套機制，Codex／agy 成員（codex-runner，兩種 engine）只有一部分。**要的是對照表上每一列都補齊，不是修這一個。**

本分支已經有上一輪做的 6 個 commit（1026d755..a31eb0e2）：
- 登入換了、定時、到點都會試探
- 新訊息和 Call 當試探
- 每次轉換只通知一次

先檢查這些，再往下補。

## 第一步：對照表（先做、寫進 docs）
讀 Claude 這邊的每一條路，逐列寫清楚：Claude 怎麼做（檔案:行）、codex-runner 現在怎麼做（檔案:行）、缺什麼。

**Claude 這邊要讀的**：
- `~/Development/Joey-Crablabs-Skills/tools/harness/usage_wall.py`
  - docstring 就是合約，「every delivery path … reads the result」
  - hook 和 keeper
  - 每 60 秒依（model, account）一組試探
  - probe_retry、重開一次、probe_blind、BTCC 動態和呼叫
- `plugins/telegram-http/usage-wall.ts`：daemon 讀 wall 狀態、「any new item is a probe」、personCanProbe、進入／解除通知、system-alert 在牆內不轉送
- `plugins/telegram-http/lanes-main.ts`：StopFailure 的處理、wall 期間的交付、主線卡住的通知
- Onsen 狀態：額度受限的 blocker、釘選
- 撞牆前自動換帳號：Claude 帳號的輪換和預排換帳號，看額度表決定換到哪個帳號
  - 在 `~/.claude/tools/`、`~/bt-control-center` 的 scheduler 或 fleet-agents、`~/.claude/fleet-pins/` 裡找實際在跑的那一套
  - 讀實際程式，不要猜
- 額度站和 quota-poller：每個帳號的額度、使用中的機器

**對照表至少要有這幾列**：

| 列 | 內容 |
|---|---|
| 1 | 偵測進入上限 |
| 2 | 上限狀態只有一個來源，其他路徑都讀它 |
| 3 | 試探（定時、新訊息、到點） |
| 4 | 換帳號後立刻試探 |
| 5 | **撞上限時自動換到還有額度的帳號** |
| 6 | 解除 |
| 7 | 通知 Joey 和 BTCC（進入、解除、只發一次） |
| 8 | Onsen 狀態和釘選 |
| 9 | 上限期間收到的東西怎麼處理（轉送或保留） |
| 10 | 試探說不準時的保護（probe_blind 那類） |
| 11 | 重開後的狀態 |
| 12 | 額度站顯示 |

## 第二步：每一列都補齊
- **codex-runner**（`plugins/telegram-http/codex-runner/`，codex 和 agy 兩種 engine 都要）：照對照表補到跟 Claude 這邊同一個行為
  - Codex 本身沒有的東西（例如 Claude 的 model pin），寫「不適用」和理由
- **上限狀態單一來源**：Codex 成員也要寫進 Claude 那套讀的狀態檔（或同等的單一來源），讓 system-alert、watchdog、keep-warm、scheduler、BTCC 讀到的跟 Claude 成員一樣
  - 改哪邊由你決定：在 usage_wall.py 認得 Codex 成員，或 runner 寫同格式的檔
  - 要說明理由
- **自動換帳號（第 5 列）**：Codex 的登入是整台機器一份（`~/.codex/auth.json`）。帳號存放在 `~/.codex-accounts/<email>/auth.json`，切換工具是 `~/codex-dev/codex-accounts/tools/codex-swap.py`，已部署在 Mac mini 的 `~/.claude/tools/codex-swap.py`
  - 撞上限時，從那台機器有的帳號裡挑額度還有的一個，用 codex-swap 換過去，然後試探
  - 額度用 quota-poller 讀的那一套（`codex app-server` 的 `account/rateLimits/read`）
  - 全部帳號都滿了就照原規則等，並通知
  - 同一台的其他 runner 會一起受益，也要確認不會互相搶著換：要有鎖、要去重
- 不改登入檔內容，不印任何憑證；身分只用 email 和檔案中繼資料

## 第三步：測試（先寫會失敗的）
對照表每一列至少一個測試，包含：
- 換帳號後恢復
- 自動換到有額度的帳號
- 全部滿了照原規則等
- 兩個 runner 同時撞上限只換一次
- 試探說不準時的保護
- 重開後的狀態

## 分支
- `crab-labs-plugins`：繼續在 `~/codex-dev/codex-wall-switch`（分支 codex-wall-switch）
- `codex-accounts`：在 `~/codex-dev/codex-accounts` 開分支 `auto-switch`
- `Joey-Crablabs-Skills`（usage_wall.py）如果要改：clone 到 `~/codex-dev/jcs-usage-wall`，開分支
- 小步 commit，都不 push、不併 main

## 規矩
- 只在工作站做；不碰正式機、Mac mini、agent 資料夾；不對任何人、Onsen 或 BTCC 送東西；不讀不印憑證
- 測試一律用：

```
T=$(mktemp -d /tmp/rel-XXXX)
trap 'rm -r "$T"' EXIT
TMPDIR=$T CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun-versions/1.3.11/bun test …
```

  跑完要清掉
- 相關測試加 telegram-http 全套；codex-accounts 和 usage_wall.py 跑它們自己的測試

## 回報（最後一則，繁體中文）
1. 對照表，每列標「已補」「已有」「不適用（理由）」
2. 每個 repo 的 commit
3. 測試數字
4. 部署需要動哪些正式機上的東西，按順序列（我來做）
