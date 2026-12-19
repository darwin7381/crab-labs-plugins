# 任務：日期格式器只建一次、重複使用（修 Nestor 常駐程式的原生記憶體漏洞）

## 一手證據（12-19，MacBook Air，macOS 27.2.1，正式機同一顆 Bun 1.3.11）
- 每個動作做 3,000 次，`Bun.gc(true)` 之後用 Apple 的 `heap` 數活著的配置，看 64 位元組和 160 位元組各多了幾個
- 以下每呼叫一次，**永久**留下一個 64 B 加一個 160 B，做兩輪都是線性成長，GC 回收不掉：
  - `new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })`
  - `toLocaleTimeString('en-GB', { timeZone })`
  - `new Intl.DateTimeFormat(...)`（不管有沒有呼叫 `.format`）
- 以下都是 0：
  - 同一個已建好的 `Intl.DateTimeFormat` 重複 `.format()`、`.formatToParts()`
  - 數字的 `toLocaleString`、`Intl.NumberFormat`
  - 不帶參數的 `toLocaleString()`
- 正式機上 Nestor 的 tg 常駐程式（1.59.61），24 小時多出約 14.7 萬個 64 B 和 14.9 萬個 160 B；同版的三明治大師沒有
- 重現程式在 `briefs/pair-probe2.ts`（需要 macOS 的 `/usr/bin/heap`）

## 要做的
1. 整個 repo（`plugins/` 底下所有程式，含 telegram-http、agent-inbox、discord-http 和子資料夾；測試和 test-fixtures 除外）找出每一處**每次呼叫都新建**日期格式器的寫法：
   - `new Intl.DateTimeFormat(` 不在模組層級，也沒有快取
   - `toLocaleString(` `toLocaleTimeString(` `toLocaleDateString(` 帶 locale 或 options 參數的
   - 已知的：`usage-wall.ts:170` hhmmTaipei、`model-control.ts:40` taipei、`lanes-followup.ts:63` simTime、`mail-deadline.ts:105`（看是不是每次重建）、`fleet-mail.ts:463`
2. 改成共用的快取：例如一個 `intl-cache.ts`，用 locale 和 options 當 key，回傳同一個 `Intl.DateTimeFormat`
   - 輸出字串要跟原本**完全一樣**
   - 時區由環境變數決定的（例如 `LANES_TZ`），以實際的值當 key
3. 加測試：
   - 每個改過的函式，輸出跟改前一樣（用固定時間）
   - 快取同樣參數時回傳同一個物件
   - 加一個靜態檢查測試：掃 `plugins/**/*.ts`（不含測試），出現每次新建的寫法就失敗，避免以後又寫回去
4. 在 `docs/` 寫一段說明：為什麼不能每次新建日期格式器（Bun 1.3.11 macOS 的這個行為），附上量測方法

## 分支
- 在 `~/codex-dev/crab-labs-plugins` 從 `origin/rel-1.59.61`（3860e31b）開 `intl-cache`
- 改完之後，同樣的改動也做在 `~/codex-dev/state-store`（分支 state-store），各自 commit
- 小步 commit，不 push、不併 main

## 規矩
- 只在工作站做，不碰正式機、Mac mini、agent 資料夾，不對任何人或 Onsen 送東西，不讀或印憑證
- 測試用 `~/.bun-versions/1.3.11/bun`、`TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null`
- 相關測試和全套都要跑；state-store 那邊照它原本的兩種 WAL 模式跑相關測試

## 回報（最後一則）
- 找到的所有位置（檔案:行）
- 改法
- 兩個分支各自的 commit
- 測試數字
