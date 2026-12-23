import { monotonicFactory } from 'ulid'
import { currentContext, type UserContext } from '../user-context'
import * as schema from './schema'

function forward<K extends 'db' | 'sqlite'>(key: K): UserContext[K] {
  return new Proxy({} as UserContext[K], {
    get(_target, property) {
      const target = currentContext()[key]
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
export const db = forward('db')
export const sqlite = forward('sqlite')
export const newId = monotonicFactory()

/** 兼容直接初始化数据库的测试；首次访问连接时已完成迁移与种子数据。 */
export function initDatabase() {
  currentContext()
}

export function getSetting<T>(key: string): T | undefined {
  // 每次请求会反复检查设置。复用当前用户连接上的预编译查询，值仍逐次读取，保留事务内可见性。
  const row = db.$client.query<{ value: string | null }, [string]>('SELECT value FROM settings WHERE key = ?').get(key)
  if (!row) return undefined
  return (row.value === null ? null : JSON.parse(row.value)) as T
}

export function setSetting(key: string, value: unknown) {
  db.insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } })
    .run()
}
