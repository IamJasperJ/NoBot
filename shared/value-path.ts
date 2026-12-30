export function readPath(data: unknown, keys: readonly string[]): string {
  let value = data
  for (const k of keys) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, k)) return ''
    value = Reflect.get(value, k)
  }
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
}
