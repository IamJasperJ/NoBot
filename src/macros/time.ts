import type { MacroOptions } from './engine.ts'

const dates = new Set([
  'time',
  'date',
  'weekday',
  'isotime',
  'isodate',
  'datetimeformat',
  'idleduration',
  'idle_duration',
  'timediff',
])
const months = 'January February March April May June July August September October November December'.split(' ')
const weekdays = 'Sunday Monday Tuesday Wednesday Thursday Friday Saturday'.split(' ')
const pad = (n: number) => String(n).padStart(2, '0')

function duration(ms: number, zh: boolean, relative: boolean) {
  const seconds = Math.abs(ms) / 1000
  const units = [
    ['year', '年', 31536000],
    ['month', '个月', 2592000],
    ['day', '天', 86400],
    ['hour', '小时', 3600],
    ['minute', '分钟', 60],
    ['second', '秒', 1],
  ] as const
  const [unit, word, size] = units.find(([, , n]) => seconds >= n) ?? units[5]
  const amount = Math.round(seconds / size)
  const result = zh ? `${amount}${word}` : `${amount} ${unit}${amount === 1 ? '' : 's'}`
  if (!relative) return result
  if (zh) return result + (ms > 0 ? '后' : '前')
  return ms > 0 ? `in ${result}` : `${result} ago`
}

// Use the caller's time snapshot. Wall-clock macros are independent of {{storyTime}}.
export function timeValue(name: string, args: string[], options?: MacroOptions) {
  if (!dates.has(name)) return
  const zh = options?.locale === 'zh'
  if (name === 'timediff') {
    if (args.length !== 2) return
    const delta = Date.parse(args[0]!) - Date.parse(args[1]!)
    return Number.isFinite(delta) ? duration(delta, zh, true) : undefined
  }
  if (options?.now === undefined || !Number.isFinite(options.now)) return
  if (name === 'idleduration' || name === 'idle_duration') {
    const last = options.history?.findLast((m) => m.role === 'user' && m.timestamp)?.timestamp
    return last ? duration(options.now - last, zh, false) : zh ? '刚刚' : 'just now'
  }
  const date = new Date(options.now)
  const h = date.getHours()
  const m = date.getMinutes()
  const d = date.getDate()
  const mo = date.getMonth() + 1
  const y = date.getFullYear()
  const weekday = zh ? `星期${'日一二三四五六'[date.getDay()]}` : weekdays[date.getDay()]!
  if (name === 'time' && args.length === 1) {
    const zone = /^utc([+-]\d{1,2})$/i.exec(args[0]!)
    if (!zone || Math.abs(Number(zone[1])) > 14) return
    return `${pad((date.getUTCHours() + Number(zone[1]) + 24) % 24)}:${pad(date.getUTCMinutes())}`
  }
  if (name !== 'datetimeformat' && args.length) return
  const clock = `${pad(h)}:${pad(m)}`
  const long = zh ? `${y}年${mo}月${d}日` : `${months[mo - 1]} ${d}, ${y}`
  if (name === 'weekday') return weekday
  if (name === 'time' || name === 'isotime') return clock
  if (name === 'isodate') return `${y}-${pad(mo)}-${pad(d)}`
  if (name === 'date') return long
  if (args.length !== 1 || !args[0] || args[0].length > 512) return
  const off = -date.getTimezoneOffset()
  const zone = `${(off < 0 ? '-' : '+') + pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  const month = zh ? `${mo}月` : months[mo - 1]!
  const shortDay = zh ? `周${weekday.at(-1)}` : weekday.slice(0, 3)
  const tokens: Record<string, string | number> = {
    YYYY: y,
    YY: pad(y % 100),
    MMMM: month,
    MMM: month.slice(0, 3),
    MM: pad(mo),
    M: mo,
    DD: pad(d),
    D: d,
    dddd: weekday,
    ddd: shortDay,
    dd: shortDay.slice(0, 2),
    d: date.getDay(),
    HH: pad(h),
    H: h,
    hh: pad(h % 12 || 12),
    h: h % 12 || 12,
    mm: pad(m),
    m,
    ss: pad(date.getSeconds()),
    s: date.getSeconds(),
    SSS: String(date.getMilliseconds()).padStart(3, '0'),
    A: h < 12 ? 'AM' : 'PM',
    a: h < 12 ? 'am' : 'pm',
    Z: zone,
    ZZ: zone.replace(':', ''),
    X: Math.floor(date.getTime() / 1000),
    x: date.getTime(),
    LT: clock,
    LTS: `${clock}:${pad(date.getSeconds())}`,
    L: zh ? `${y}/${pad(mo)}/${pad(d)}` : `${pad(mo)}/${pad(d)}/${y}`,
    LL: long,
    LLL: `${long} ${clock}`,
    LLLL: zh ? `${long}${weekday} ${clock}` : `${weekday}, ${long} ${clock}`,
  }
  return args[0].replace(/\[[^\]]*\]|YYYY|YY|M{1,4}|DD?|d{1,4}|HH?|hh?|mm?|ss?|SSS|[AaXx]|ZZ?|LTS?|L{1,4}/g, (key) =>
    key.startsWith('[') ? key.slice(1, -1) : String(tokens[key]),
  )
}
