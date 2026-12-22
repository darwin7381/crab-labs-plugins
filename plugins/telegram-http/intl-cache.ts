// Bun 1.3.11 on macOS retains native allocations per constructor call (docs/intl-cache.md).
// Callers supply plain options and the actual zone, never the date being formatted.
const formats = new Map<string, Intl.DateTimeFormat>()

export function dateTimeFormat(locale: string, options: Intl.DateTimeFormatOptions & { timeZone: string }): Intl.DateTimeFormat {
  // Intl options are flat. Sort their names so object insertion order doesn't split the cache.
  const key = JSON.stringify([locale, options], Object.keys(options).sort())
  let format = formats.get(key)
  if (!format) {
    format = new Intl.DateTimeFormat(locale, options)
    formats.set(key, format)
  }
  return format
}

export function wallClockFormat(timeZone: string): Intl.DateTimeFormat {
  return dateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit' })
}
