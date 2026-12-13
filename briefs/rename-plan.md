# 常駐程式改名：telegram-http → onsen（設計）

> Joey TG 9484、9498：「怎麼還繼續叫這個舊名字？不是應該進化成Onsen版本的名字嗎？」「我要你們做的是真正的正規的東西」。
> 盤點全文：`knowledge/rename-inventory.md`（2026-12-13 19:1xZ，三台都讀到、只讀）。

## 新名字

| 東西 | 現在 | 改成 |
|---|---|---|
| 外掛名（plugin.json） | `telegram-http` | `onsen` |
| MCP 伺服器名（.mcp.json） | `telegram-http` | `onsen` |
| agent 看到的工具名 | `mcp__plugin_telegram-http_telegram-http__reply` … | `mcp__plugin_onsen_onsen__reply` … |
| 程式資料夾 | `plugins/telegram-http/` | `plugins/onsen/` |
| 啟動參數 | `--channels plugin:telegram-http@crab-labs-plugins` | `--channels plugin:onsen@crab-labs-plugins` |
| Mac 常駐程式 | `com.btai.telegram-daemon.<agent>` | `com.btai.onsen.<agent>` |
| txmonster 常駐程式 | `telegram-daemon.<agent>.service` | `onsen.<agent>.service` |
| 埠號變數 | `TELEGRAM_HTTP_PORT` | `ONSEN_PORT`（舊名照讀一版） |

這一版不改：
- 每隻的狀態資料夾 `.telegram-state`。裡面有 bot token，46＋18 份 `.gitignore` 和分身的禁寫規則都靠這個名字保護，改名會讓 token 可能被 commit。
- `agent-inbox` 外掛。它是寄信那一條，下一步再看要不要併進 onsen。

## 為什麼要分段

以下數字都出自盤點：

- **agent-inbox 跟它是同一份程式。** `agent-inbox/server.ts` 載入的是 `../telegram-http/server.ts`，47 支 agent-inbox 都讀 `TELEGRAM_HTTP_PORT`。資料夾直接改名，寄信那條就跟著斷。
- **很多地方寫死了舊路徑或舊名字：**
  - 約 137 份產生出來的設定檔，hook 用的是寫死的絕對路徑 `plugins/telegram-http/lanes-hooks/*.py`。
  - Mac mini 的監督程式從 `plugins/telegram-http/fleet-launch.ts` 啟動每一隻。
  - 換版、漂移檢查、txmonster 的 `mcp-orphan-keeper.py` 都用舊名字找常駐程式。名字一改，它們不會報錯，只會「換完 0 支」。
- **允許清單沒改，agent 會無聲收不到訊息。** 三台受管的 `allowedChannelPlugins`（root 權限）沒加新名字，agent 照樣開得起來，只是收不到訊息。
- **檢查回覆的 hook 認工具全名。** `check_tg_reply.py`、`check_tg_opening_ack.py`、`main-summary-gate.py` 用的都是完整工具名，工具改名後會以為 agent 沒回覆，可能擋住回合結束。
- **規則檔寫著舊工具名。** 全域 CLAUDE.md、36＋13 份 workspace CLAUDE.md、5 個 skill，總共 128 份記憶檔。不改的話，模型會去找已經不存在的工具。

## 分四段

### 第 1 段：新舊名字都認的程式（1.60.0）

這段對 agent 完全看不出變化。

- repo 裡資料夾改成 `plugins/onsen/`，留 `plugins/telegram-http` → `onsen` 的連結一版。這樣舊的絕對路徑、agent-inbox 的 import、canaries 都照樣能用。
- 先在 marketplace 裡把兩個外掛都登記（`onsen` 和 `telegram-http`），指向同一份程式。各機 `claude plugin install onsen@crab-labs-plugins`。
- 程式讀 `ONSEN_PORT`，沒有就讀 `TELEGRAM_HTTP_PORT`。
- hook、gate、`joey_comms.py` 等比對工具名的地方，新舊兩種都認。
- 換版、漂移、監督、orphan-keeper、bridge 找常駐程式時，新舊 label 和路徑都認。
- 全套測試，再加一條：舊名字的 agent 和新名字的 agent 同時在線，收發、寄信、`/clear`、`/model` 都對。

### 第 2 段：設定和規則換到新名字

還是不重開 agent。

- 三台受管的 `allowedChannelPlugins` 加上 `onsen@crab-labs-plugins`，舊的先留著。這要 root：Mac mini、MBP 照既有流程，txmonster 用 sudo。
- 規則檔裡的工具名用程式一次改：全域、workspace CLAUDE.md、skill、記憶檔。改完逐份 diff 檢查，不是盲目取代。
- 監督程式、`claude-agent@.service`、啟動設定先備好新名字的版本，等第 3 段切換時才換上。

### 第 3 段：逐隻切換（要你挑時段、說「上」）

每隻做三件事：
1. 新名字的常駐程式起來。
2. agent 重開一次，啟動參數換成 `plugin:onsen@…`，新的工具名才會生效。
3. 舊名字的常駐程式停掉。

順序：
1. 金絲雀（athena），驗收發、寄信、`agent-watch`、hook、置頂。
2. Mac mini 全隊，一隻一隻來，忙的跳過、稍後再補。
3. txmonster，然後 MBP。
4. 最後是我（channel bot）。

每隻切完驗：新 label 在跑、`/healthz` 正常、工具名是新的、舊常駐程式停了、收得到你的訊息。

### 第 4 段：收尾（下一版）

- 拿掉 `telegram-http` 的連結和舊名字登記，允許清單只留新名字。
- 舊 label 的 plist／unit 移到 `_archive`。

## 退回

- 第 1、2 段：程式和設定都是相容的，退回就是換回上一版程式。
- 第 3 段：每隻 agent 退回 = 舊 label 起來、啟動參數換回舊名、agent 重開。舊的 plist／unit 第 4 段之前都保留不刪。

## 跟記憶體修正的關係

記憶體修正（1.59.53，含 Chiron 的 v2 合回主線）先出，第 1 段的程式疊在它上面。兩件不混在同一次切換裡，出了問題才分得出是哪一件造成的。
