# 常駐程式要重用日期格式器

12 月 19 日在 MacBook Air（macOS 27.2.1、Bun 1.3.11）的量測中，每次建立帶語系或時區參數的
`Intl.DateTimeFormat`，強制 GC 後仍多一個 64 B 和一個 160 B 的原生配置。即使沒有呼叫
`.format()` 也一樣。帶語系和時區的 `Date.toLocaleString()`、`Date.toLocaleTimeString()`
也出現這對配置。連做兩輪，存活數隨呼叫次數線性增加。重用同一個格式器呼叫
`.format()` 或 `.formatToParts()`，兩個大小的增量都是 0。數字格式化和無參數的
`Date.toLocaleString()` 也都是 0。在同一台 Air 上，不帶參數的 `Intl.DateTimeFormat()` 和
`new Intl.DateTimeFormat()` 各呼叫 3,000 次後強制 GC，64 B 和 160 B 的存活配置增量都是 0。
這些結果只涵蓋上述執行環境。

需要指定語系或時區時，請用 [dateTimeFormat](../intl-cache.ts) 取得格式器。固定格式可以直接存成模組常數。
動態時區要傳入當次解析出的值，例如 `process.env.LANES_TZ || 'Asia/Taipei'`。
快取鍵包含語系和依名稱排序的選項，時間戳只傳給格式器。替換日期的 `toLocale*` 時要明列
原本顯示的欄位，因為這些方法和建構式的預設欄位不同。單檔部署的 [fleet-launch](../fleet-launch.ts)
每次呼叫 `ps` 前都用 `Intl.DateTimeFormat().resolvedOptions().timeZone` 取得當下的時區，
因為即使 `process.env.TZ` 沒變，Bun 的實際時區仍可能改變。
可用 [靜態測試](../intl-cache-static.test.ts) 檢查各外掛。

## 在 macOS 重測

從有 `briefs/pair-probe2.ts` 的儲存庫根目錄（`intl-cache` 分支）執行下列指令。

```sh
TMPDIR=/tmp CRAB_LABS_PLUGINS_ENV=/dev/null \
  ~/.bun-versions/1.3.11/bun --no-env-file briefs/pair-probe2.ts 3000
```

1. 每組操作前後執行 `Bun.gc(true)`，以 `/usr/bin/heap <Bun 的 PID>` 讀取同一程序的
   `All zones` 摘要。先確認有 `Sizes` 和兩個大小的計數，避免把取樣失敗當成零成長。
2. 各做 3,000 次。用操作後減去操作前的存活配置數，分別看 `d64` 和 `d160`。
   若每次留下一對，兩欄每輪都會各增加約 3,000。對照組在取樣前就建好格式器。
3. 程式已含兩輪帶時區的 `toLocaleString`。要單測建構式，可在 `ops` 加入兩個不同名稱的
   `() => new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei' })`，再比較兩輪增量。
