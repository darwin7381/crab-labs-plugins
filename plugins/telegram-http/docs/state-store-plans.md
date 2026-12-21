# 車道狀態查詢計畫

在工作站以 Bun 1.3.11 和 SQLite 3.51.2，用 lanes-schema.sql 建立空庫，直接對 lanes-queries.ts 的 SQL 執行 EXPLAIN QUERY PLAN。以下保留 id、parent 和 detail。實際計畫可能隨 SQLite 版本與統計資料變動。

lanes-store.test.ts 的 indexed point 測試檢查這些主要查詢是否出現全表掃描或額外排序。batchTick 合併記憶體內的進行中事件和 waiting_events 中仍有待決卡的已結案事件，逐卡檢查是否已經排入批次。

## get

```sql
EXPLAIN QUERY PLAN
SELECT id,rec,ts,state,created,n,version,fields,NULL AS block FROM rows WHERE rec=?1 AND id=?2
  UNION ALL SELECT id,rec,ts,state,created,n,version,NULL,block FROM archived WHERE rec=?1 AND id=?2
```

```text
1 0 COMPOUND QUERY
2 1 LEFT-MOST SUBQUERY
5 2 SEARCH rows USING INDEX sqlite_autoindex_rows_1 (rec=? AND id=?)
24 1 UNION ALL
27 24 SEARCH archived USING INDEX sqlite_autoindex_archived_1 (rec=? AND id=?)
```

## recent

```sql
EXPLAIN QUERY PLAN
SELECT id,rec,ts,state,created,n,version,fields,NULL AS block FROM rows WHERE terminal=1 AND rec=?1
  AND n>=COALESCE((SELECT n FROM rows WHERE terminal=1 AND rec=?1 ORDER BY n DESC LIMIT 1 OFFSET 127),0) ORDER BY n
```

```text
4 0 SEARCH rows USING INDEX rows_by_rec (terminal=? AND rec=? AND n>?)
10 0 SCALAR SUBQUERY 1
18 10 SEARCH rows USING COVERING INDEX rows_by_rec (terminal=? AND rec=?)
```

## tag scan

```sql
EXPLAIN QUERY PLAN
SELECT id,rec,ts,state,created,n,version,fields,NULL AS block FROM rows WHERE terminal=1 AND rec=?1 AND n IN (SELECT n FROM tagged WHERE tag=?2)
    UNION ALL SELECT id,rec,ts,state,created,n,version,NULL,block FROM archived WHERE terminal=1 AND rec=?1 AND n IN (SELECT n FROM tagged WHERE tag=?2) ORDER BY n
```

```text
1 0 MERGE (UNION ALL)
3 1 LEFT
7 3 SEARCH rows USING INDEX rows_by_rec (terminal=? AND rec=? AND n=?)
14 3 LIST SUBQUERY 1
17 14 SEARCH tagged USING PRIMARY KEY (tag=?)
27 14 CREATE BLOOM FILTER
55 1 RIGHT
59 55 SEARCH archived USING INDEX archived_by_rec (terminal=? AND rec=? AND n=?)
66 55 LIST SUBQUERY 3
69 66 SEARCH tagged USING PRIMARY KEY (tag=?)
79 66 CREATE BLOOM FILTER
```

## lastRunHead

```sql
EXPLAIN QUERY PLAN
SELECT run_ts AS ts,run_id AS run,n FROM rows WHERE lane=?1 AND run_ts IS NOT NULL
  UNION ALL SELECT run_ts,run_id,n FROM archived WHERE lane=?1 AND run_ts IS NOT NULL ORDER BY ts DESC,n DESC LIMIT 1
```

```text
4 0 MERGE (UNION ALL)
6 4 LEFT
9 6 SEARCH rows USING COVERING INDEX rows_last_run (lane=? AND run_ts>?)
25 4 RIGHT
28 25 SEARCH archived USING COVERING INDEX archived_last_run (lane=? AND run_ts>?)
```

## batchTick 待決事件

```sql
EXPLAIN QUERY PLAN
SELECT body FROM waiting_events WHERE n IN (SELECT n FROM tagged WHERE tag='waiting') ORDER BY n
```

```text
3 0 SEARCH waiting_events USING INTEGER PRIMARY KEY (rowid=?)
7 0 LIST SUBQUERY 1
10 7 SEARCH tagged USING PRIMARY KEY (tag=?)
18 7 CREATE BLOOM FILTER
```

## batchTick 已排入批次的卡

```sql
EXPLAIN QUERY PLAN
SELECT 1 FROM tagged WHERE tag=? LIMIT 1
```

```text
3 0 SEARCH tagged USING PRIMARY KEY (tag=?)
```

## 第五輪熱路徑驗證

工作站 Linux，Bun 1.3.11，SQLite 3.51.2。使用同一份[量測程式](../test-fixtures/state-store-hot.ts)，
分別載入 `6c058d7e` 和 `6f2891f9`，每種情境各跑三個獨立程序，表中為三次的中位數，單位為毫秒。
只計同步查詢或一次 tick，排除產生資料、首次歸檔和開機。倒數的開機解壓次數另計。
每次 prompt 實驗先產生 50,000 筆各約 2 KiB 的完成訊息，未執行 ANALYZE，量九次未命中的中位數。
peerTurn 的 1,000 筆訊息共用同一 generation，各有自己的 prompt，全部在四個壓縮區段之內。
倒數有一筆鬧鐘和 254 筆已履行或取消的待送訊息。單點測試依序取回同一區段內 254 個不同事件。

| 量測 | 一般修前 | 一般修後 | 持久 WAL 修前 | 持久 WAL 修後 | 每次解壓數，兩模式相同 |
|---|---:|---:|---:|---:|---:|
| main.tick × 1 | 174.386 | 3.651 | 158.349 | 3.932 | 254 → 0 |
| Journal.get × 254 | 197.682 | 7.954 | 172.476 | 8.290 | 254 → 1 |
| turnWork × 1 | 79.701 | 0.052 | 80.052 | 0.042 | 0 → 0 |
| peerTurn × 1 | 707.969 | 4.394 | 683.329 | 4.464 | 1006 → 2 |

倒數開機的解壓次數也從 254 降至 0。peerTurn 只解壓註冊和目標 prompt 所在的兩個區段。
[回歸測試](../lanes-hot.test.ts)檢查實際解壓次數、回傳結果和查詢計畫。時間會隨機器和當時負載變動。
在兩個版本各放入相同量測程式，於 plugins/telegram-http 執行下列指令即可複測。

```sh
for i in 1 2 3
do
  for mode in 0 1
  do
    for metric in tick get prompt peer
    do
      env -i PATH="$PATH" HOME="$SCRATCH" TMPDIR="$SCRATCH" CRAB_LABS_PLUGINS_ENV=/dev/null \
        LANES_TEST_PERSIST_WAL="$mode" bun --no-env-file --no-install test-fixtures/state-store-hot.ts "$metric"
    done
  done
done
```

下列計畫依序對應 turnWork 的完成列、peerTurn 的熱資料、peerTurn 的月檔區段。
第一條 SQL 由 [promptSQL](../lanes-queries.ts) 匯出，回歸測試也攔取 turnWork 實際 prepare 的語句。
後兩條見 [history](../lanes-retention.ts)。修前的 turnWork 採用 rows_by_time、SCAN all_rows 和額外排序。
修後以兩個 prompt 索引合併。最後一條計畫的暫存排序只處理 block_keys 篩出的區段。

```sql
EXPLAIN QUERY PLAN
SELECT id,rec,ts,state,created,n,version,fields,NULL AS block FROM rows INDEXED BY rows_by_prompt
  WHERE terminal=1 AND rec=?1 AND prompt=?2
  UNION ALL SELECT id,rec,ts,state,created,n,version,NULL,block FROM archived INDEXED BY archived_by_prompt
  WHERE rec=?1 AND prompt=?2 ORDER BY n;

EXPLAIN QUERY PLAN
SELECT * FROM transitions WHERE rec='msg' AND json_extract(fields,'$.prompt_id')=? AND ts<=? ORDER BY seq;

EXPLAIN QUERY PLAN
SELECT * FROM blocks WHERE first_seq IS NOT NULL AND block IN (SELECT block FROM block_keys WHERE kind=? AND key=?) ORDER BY first_seq;
```

### Bun 1.3.11 一般模式

```text
1 0 MERGE (UNION ALL)
3 1 LEFT
7 3 SEARCH rows USING INDEX rows_by_prompt (prompt=?)
31 1 RIGHT
35 31 SEARCH archived USING INDEX archived_by_prompt (prompt=?)

4 0 SEARCH transitions USING INDEX change_prompt (<expr>=?)

3 0 SEARCH blocks USING INTEGER PRIMARY KEY (rowid=?)
7 0 LIST SUBQUERY 1
10 7 SEARCH block_keys USING PRIMARY KEY (kind=? AND key=?)
22 7 CREATE BLOOM FILTER
42 0 USE TEMP B-TREE FOR ORDER BY
```

### Bun 1.3.11 與 LANES_TEST_PERSIST_WAL=1

```text
1 0 MERGE (UNION ALL)
3 1 LEFT
7 3 SEARCH rows USING INDEX rows_by_prompt (prompt=?)
31 1 RIGHT
35 31 SEARCH archived USING INDEX archived_by_prompt (prompt=?)

4 0 SEARCH transitions USING INDEX change_prompt (<expr>=?)

3 0 SEARCH blocks USING INTEGER PRIMARY KEY (rowid=?)
7 0 LIST SUBQUERY 1
10 7 SEARCH block_keys USING PRIMARY KEY (kind=? AND key=?)
22 7 CREATE BLOOM FILTER
42 0 USE TEMP B-TREE FOR ORDER BY
```
