import { z } from 'zod'
import { storageKey } from '../accounts/session.ts'

const command = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('load'), script: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.strictObject({ op: z.literal('set'), name: z.string().max(1024), value: z.string().max(5 * 1024 * 1024) }),
  z.strictObject({ op: z.literal('remove'), name: z.string().max(1024) }),
  z.strictObject({ op: z.literal('clear') }),
])

function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(storageKey('nobot.plugin.device'), 1)
    req.onupgradeneeded = () => req.result.createObjectStore('settings')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

// One isolated storage area per plugin, world and script version. Keep individual key updates independent.
export function deviceStorage(plugin: string, world: number, signal: AbortSignal) {
  let db: IDBDatabase | undefined
  let prefix: [string, number, string] | undefined
  signal.addEventListener('abort', () => db?.close(), { once: true })
  return async (input: unknown) => {
    const op = command.parse(input)
    if (op.op === 'load') {
      if (prefix) throw Error('Storage already open')
      prefix = [plugin, world, op.script]
      db = await open()
      if (signal.aborted) db.close()
    }
    signal.throwIfAborted()
    if (!db || !prefix) throw Error('Storage unavailable')
    const transaction = db.transaction('settings', op.op === 'load' ? 'readonly' : 'readwrite')
    const store = transaction.objectStore('settings')
    const range = IDBKeyRange.bound(prefix, [...prefix, []], false, true)
    const result: [string, string][] = []
    if (op.op === 'load') {
      const read = store.openCursor(range)
      read.onsuccess = () => {
        const cursor = read.result
        if (!cursor) return
        result.push([(cursor.key as string[])[3]!, cursor.value])
        cursor.continue()
      }
    } else if (op.op === 'clear') store.delete(range)
    else if (op.op === 'remove') store.delete([...prefix, op.name])
    else store.put(op.value, [...prefix, op.name])
    return new Promise<[string, string][]>((resolve, reject) => {
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(transaction.error)
    })
  }
}
