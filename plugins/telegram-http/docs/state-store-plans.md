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
