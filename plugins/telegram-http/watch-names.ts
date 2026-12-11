// The names people and agents actually use for a member (「三明治大師」, 「天龍會會長」) are in the fleet's organisation chart, not in Onsen's
// roster. Joey TG sonn:9357: 「支援他輸入要看的agent代號或名稱之類的」. Read from the Skills checkout every machine pulls; cached by mtime.
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

let cache: { path: string; mtimeMs: number; size: number; names: Map<string, string[]> } | null = null
const ROW = /\*\*([^*|\n]{1,60})\*\*（mesh id `([\w.-]{1,64})`）/g

/** id → the names the organisation chart gives it (「**三明治大師**（mesh id `sandwich-master`）」). An unreadable chart: no names. */
export function orgNames(path = process.env.ORG_CHART_PATH || join(homedir(), 'Development', 'Joey-Crablabs-Skills', 'ORG-CHART.md')): Map<string, string[]> {
  try {
    const st = statSync(path)
    if (cache && cache.path === path && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.names
    if (st.size > 2 * 1024 * 1024) return new Map()
    const names = new Map<string, string[]>()
    for (const m of readFileSync(path, 'utf8').matchAll(ROW)) {
      const name = m[1]!.trim(), id = m[2]!
      if (!name || name === id) continue
      names.set(id, [...new Set([...(names.get(id) ?? []), name])])
    }
    cache = { path, mtimeMs: st.mtimeMs, size: st.size, names }
    return names
  } catch { return new Map() }
}
