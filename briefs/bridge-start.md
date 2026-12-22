# 任務：telegram-bridge 的 /start、/help 文字要符合成員的實際情況

## 一手證據（Mnemosyne #216113，12-20 10:30Z）
驗收號對兩個 Codex 成員的 bot 按 /start，回的都是同一段：
- 兩個 bot：@astra_master_trader_bot、@kot_astra_lead_bot
- 回的內容：

> This bot bridges Telegram to a Claude Code session. To pair: 1. DM me anything — you'll get a 6-char code 2. In Claude Code: /telegram:access pair <code> …

實際情況：
- 這兩位是 Codex 成員（codex-runner），不是 Claude Code
- Joey 已在白名單，不用配對
- 這段文字是 bridge 自己回的，`plugins/telegram-http/telegram-bridge/inbound.ts` 的 `START_TEXT`；codex-runner 不處理 /start

## 要做的
1. 讀 telegram-bridge 的程式，搞清楚兩件事：
   - bridge 載的每個成員是哪一種（Claude Code 對話、codex-runner、agy runner…），從哪裡知道
   - 發話的人是否已經在允許名單裡、配對流程對這個成員到底存不存在
2. /start 和 /help 的回覆照實際情況寫：
   - 說這個 bot 是誰（成員名稱）、訊息會交給它
   - 已經允許的人不提配對碼
   - runner 成員不提 Claude Code
   - 只有真的需要配對的情況才給配對步驟
3. 文字用繁體中文，簡短；英文原文如果別處還要用，保留在那裡
4. 加測試：每一種成員 × 已允許／未允許，回覆內容對得上

## 分支
- 在 `~/codex-dev/state-store`（分支 state-store）上做，小步 commit，不 push、不併 main

## 規矩
- 只在工作站做；不碰正式機、Mac mini、agent 資料夾；不對任何人或 Onsen 送東西；不讀不印憑證
- 測試一律用：

```
T=$(mktemp -d /tmp/rel-XXXX)
trap 'rm -rf "$T"' EXIT
TMPDIR=$T CRAB_LABS_PLUGINS_ENV=/dev/null ~/.bun-versions/1.3.11/bun test …
```

  跑完要刪（/tmp 是記憶體）
- 跑相關測試和 telegram-bridge 全部測試；state-store 兩種 WAL 模式各跑一次全套

## 回報（最後一則，繁體中文）
- 每種成員的新文字（原文貼出）
- 改了哪些檔
- commit
- 測試數字
