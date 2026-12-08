# Codex 件 P2：crab-labs-plugins：每個 claude 都帶 `--settings <帳號檔>`

先讀同資料夾的 `agent-pin-contract.md`（介面以它為準）。

## repo 與範圍

- repo：crab-labs-plugins（這個分支，main 現在是 1.59.45 `91ecd03`）。只改 `plugins/telegram-http/` 底下跟啟動有關的程式和測試。
- 全套測試的跑法：`TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=<一個空檔> bun test`（在 `plugins/telegram-http/`；不帶這兩個會有假失敗：socket 路徑太長、讀到機器的 env）。

## 要做的

1. **主對話**：`fleet-launch.ts` 的 `buildLaunch()` 組出來的 claude argv 加 `--settings <home>/.claude/fleet-pins/<agent id>.json`（agent id＝`m.name || basename(dirname(path))`，跟檔案裡現有規則同一個）。`start`（真的要開）之前確保目錄 0700、檔不存在就建 `{}`（0600，建立當下就設）；已存在不動、不讀內容、不印內容。`command --dry`／`compare` 只顯示、不寫檔。`compare` 對「live argv 少了 `--settings` 這一項、其他都一樣」要另外標一個狀態（例如 `same except --settings (takes effect at next start)`），不要跟真的不一樣混在一起。
2. **分身**：每一個由外掛開的 `claude -p`（車道主迴圈 `lanes.ts` 約第 5224 行那個 `args`、`lanes.ts` 約第 4051 行的探針、以及 fan_out／fork／open_worker／記憶整理線等任何其他會開 claude 的地方，請全部找出來列在交回裡）都帶同一隻 agent 的 `--settings` 帳號檔。agent id 從哪裡來：這些程式都知道自己是哪一隻 agent 的（工作資料夾的 manifest，或現有的 agent 名稱變數）；找不到 manifest 時**不要帶**（照舊），並在 log 記一次。帳號檔不存在時同樣先建 `{}`。
3. **`lanes-launch.ts`**：如果它也組 claude 的參數（supervisor 和 wrapper 會呼叫它），一樣帶上，跟 fleet-launch 結果一致。
4. **版本**：照 repo 的出版慣例 bump 成 1.59.46、補 CHANGELOG（看 git log 裡前幾版怎麼寫），放在最後一個 commit 之前。
5. **測試**：fleet-launch 的 argv 有 `--settings`、帳號檔建立與權限、已存在不覆寫、dry 不寫檔、compare 的新狀態；車道 spawn 的 argv 有 `--settings`；找不到 manifest 時不帶。全套要過（給數字）。

## 不要做的

- 不碰任何機器上的設定、不重開任何東西、不推 main、不出版。帳號檔裡永遠不要寫 token（那是 executor 的事）。

## 交回

commit 清單；所有會開 claude 的地方的清單（檔名:行號、有沒有加上）；測試數字；沒跑成的和原因；要 Sonn 決定的問題（分開列）。最後一個 commit 把 `briefs/` `git rm` 掉。
