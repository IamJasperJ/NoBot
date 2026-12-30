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
    const history = options.history
    const end = (history?.length ?? 0) - (options.pendingMessages ?? 0)
    const last = history?.findLast((m, i) => i < end && m.role === 'user' && m.timestamp !== undefined)?.timestamp
    return last !== undefined ? duration(options.now - last, zh, false) : zh ? '刚刚' : 'just now'
  }
  function localTime(hour: number, minute: number, seconds?: number) {
    const time = `${options?.locale === 'en' ? hour % 12 || 12 : pad(hour)}:${pad(minute)}${seconds === undefined ? '' : `:${pad(seconds)}`}`
    return options?.locale === 'en' ? `${time} ${hour < 12 ? 'AM' : 'PM'}` : time
  }
  // Use the server offset sampled for the turn, even if the browser is in a different time zone.
  const offset = options.offset ?? new Date(options.now).getTimezoneOffset()
  const date = new Date(options.now - offset * 60000)
  const h = date.getUTCHours()
  const m = date.getUTCMinutes()
  const d = date.getUTCDate()
  const mo = date.getUTCMonth() + 1
  const y = date.getUTCFullYear()
  const weekday = zh ? `星期${'日一二三四五六'[date.getUTCDay()]}` : weekdays[date.getUTCDay()]!
  if (name === 'time' && args.length === 1) {
    const zone = /^utc(?:([+-])(\d{1,2})(?::(\d{2}))?)?$/i.exec(args[0]!)
    if (!zone) return
    const minutes = Number(zone[3] ?? 0)
    const offset = Number(zone[2] ?? 0) * 60 + minutes
    if (minutes > 59 || offset > 14 * 60) return
    const time = new Date(options.now + (zone[1] === '-' ? -1 : 1) * offset * 60000)
    return localTime(time.getUTCHours(), time.getUTCMinutes())
  }
  if (name !== 'datetimeformat' && args.length) return
  const clock = localTime(h, m)
  const long = zh ? `${y}年${mo}月${d}日` : `${months[mo - 1]} ${d}, ${y}`
  if (name === 'weekday') return weekday
  if (name === 'time') return clock
  if (name === 'isotime') return `${pad(h)}:${pad(m)}`
  if (name === 'isodate') return `${y}-${pad(mo)}-${pad(d)}`
  if (name === 'date') return long
  if (args.length !== 1 || !args[0] || args[0].length > 512) return
  const off = -offset
  const zone = `${(off < 0 ? '-' : '+') + pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  const month = zh ? `${mo}月` : months[mo - 1]!
  const shortDay = zh ? `周${weekday.at(-1)}` : weekday.slice(0, 3)
  const quarter = Math.ceil(mo / 3)
  const day = (Date.UTC(y, mo - 1, d) - Date.UTC(y, 0, 1)) / 86400000 + 1
  const ordinal = (value: number) =>
    `${value}${value % 100 >= 11 && value % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][value % 10] ?? 'th')}`
  const milliseconds = String(date.getUTCMilliseconds()).padStart(3, '0')
  const tokens: Record<string, string | number> = {
    Q: quarter,
    Qo: zh ? `${quarter}季` : ordinal(quarter),
    DDD: day,
    DDDD: String(day).padStart(3, '0'),
    Do: zh ? `${d}日` : ordinal(d),
    E: date.getUTCDay() || 7,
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
    d: date.getUTCDay(),
    HH: pad(h),
    H: h,
    hh: pad(h % 12 || 12),
    h: h % 12 || 12,
    mm: pad(m),
    m,
    ss: pad(date.getUTCSeconds()),
    s: date.getUTCSeconds(),
    S: milliseconds[0]!,
    SS: milliseconds.slice(0, 2),
    SSS: milliseconds,
    A: h < 12 ? 'AM' : 'PM',
    a: h < 12 ? 'am' : 'pm',
    Z: zone,
    ZZ: zone.replace(':', ''),
    X: Math.floor(options.now / 1000),
    x: options.now,
    LT: clock,
    LTS: localTime(h, m, date.getUTCSeconds()),
    L: zh ? `${y}/${pad(mo)}/${pad(d)}` : `${pad(mo)}/${pad(d)}/${y}`,
    LL: long,
    LLL: `${long} ${clock}`,
    LLLL: zh ? `${long}${weekday} ${clock}` : `${weekday}, ${long} ${clock}`,
  }
  return args[0].replace(
    /\[[^\]]*\]|YYYY|YY|Qo?|M{1,4}|Do|D{1,4}|d{1,4}|E|HH?|hh?|mm?|ss?|S{1,3}|[AaXx]|ZZ?|LTS?|L{1,4}/g,
    (key) => (key.startsWith('[') ? key.slice(1, -1) : String(tokens[key])),
  )
}
