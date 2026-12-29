import { createHash, randomUUID } from 'node:crypto'
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { link, lstat, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { DomainError } from '../../i18n/index.ts'
import { privateDirectory } from '../../storage/database.ts'

const name = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[^./\\:\p{Cc}][^/\\:\p{Cc}]*$/u)
const version = z.string().regex(/^[a-f0-9]{64}$/)
const operation = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('read'), name }),
  z.strictObject({ op: z.literal('write'), name, text: z.string().max(8 * 1024 * 1024), version: version.optional() }),
  z.strictObject({ op: z.literal('rename'), name, previous: name, version }),
  z.strictObject({ op: z.literal('remove'), name, version }),
])
const maxBytes = 8 * 1024 * 1024
const fingerprint = (s: string) => createHash('sha256').update(s).digest('hex')
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

function deny(): never {
  throw new DomainError('PLUGIN_CAPABILITY_DENIED')
}

// 部分平台不支持 O_NOFOLLOW。只读取与目录项标识一致的普通文件。
function verifyFile(entry: BigIntStats, opened: BigIntStats, limit: number) {
  if (
    !entry.isFile() ||
    !opened.isFile() ||
    entry.dev !== opened.dev ||
    entry.ino !== opened.ino ||
    opened.nlink !== 1n ||
    opened.size > limit
  )
    deny()
}

// Package source is loaded by the host only. It is never part of a plugin's writable root.
export function packageText(directory: string, file: string, limit: number) {
  if (
    !name.safeParse(file).success ||
    !lstatSync(directory).isDirectory() ||
    !lstatSync(dirname(directory)).isDirectory()
  )
    deny()
  const path = join(directory, file)
  const entry = lstatSync(path, { bigint: true })
  if (!entry.isFile()) deny()
  const fd = openSync(path, readFlags)
  try {
    verifyFile(entry, fstatSync(fd, { bigint: true }), limit)
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

// Only flat names are accepted. No caller in the guest can create directories or links.
export function pluginFiles(parent: string, id: string) {
  const directory = privateDirectory(parent, id)
  const original = lstatSync(directory)
  const physical = realpathSync(directory)
  const verify = () => {
    const current = lstatSync(directory)
    if (
      !current.isDirectory() ||
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      realpathSync(directory) !== physical
    )
      deny()
  }
  async function read(file: string) {
    const path = join(directory, file)
    const entry = await lstat(path, { bigint: true })
    if (!entry.isFile()) deny()
    const handle = await open(path, readFlags)
    try {
      verifyFile(entry, await handle.stat({ bigint: true }), maxBytes)
      verify()
      return await handle.readFile('utf8')
    } finally {
      await handle.close()
    }
  }
  async function execute(op: z.infer<typeof operation>, signal: AbortSignal) {
    signal.throwIfAborted()
    verify()
    if (op.op === 'list') {
      const files = await readdir(directory, { withFileTypes: true })
      verify()
      return {
        names: files
          .filter((f) => f.isFile() && name.safeParse(f.name).success)
          .map((f) => f.name)
          .sort(),
      }
    }
    const path = join(directory, op.name)
    if (op.op === 'read') {
      const text = await read(op.name)
      return { text, version: fingerprint(text) }
    }
    if (op.op === 'rename' || op.op === 'remove' || op.version) {
      const source = op.op === 'rename' ? op.previous : op.name
      const current = await read(source)
      if (fingerprint(current) !== op.version) throw new Error('FILE_CHANGED')
    }
    signal.throwIfAborted()
    verify()
    if (op.op === 'remove') {
      await unlink(path)
      return {}
    }
    if (op.op === 'rename') {
      const source = join(directory, op.previous)
      await link(source, path)
      try {
        await unlink(source)
      } catch (error) {
        await unlink(path)
        throw error
      }
      return { version: op.version }
    }
    const size = Buffer.byteLength(op.text)
    if (size > maxBytes) deny()
    const entries = await readdir(directory, { withFileTypes: true })
    if (entries.length >= 256 && !op.version) deny()
    let total = size
    for (const entry of entries) {
      if (!entry.isFile() || entry.name === op.name) continue
      total += (await lstat(join(directory, entry.name))).size
      if (total > 64 * 1024 * 1024) deny()
    }
    verify()
    const temporary = join(directory, `.${randomUUID()}`)
    await writeFile(temporary, op.text, { flag: 'wx', mode: 0o600 })
    let moved = false
    try {
      signal.throwIfAborted()
      verify()
      if (op.version) {
        await rename(temporary, path)
        moved = true
      } else await link(temporary, path)
      return { version: fingerprint(op.text) }
    } finally {
      if (!moved) await unlink(temporary)
    }
  }

  let pending = Promise.resolve()
  return (value: unknown, signal: AbortSignal) => {
    const op = operation.parse(value)
    const result = pending.then(() => execute(op, signal))
    pending = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

// The owner keeps documents from an older installation. Copy once, before activation,
// without ever exposing the package directory to the guest or another account.
export async function adoptDocuments(source: string, parent: string, id: string, signal: AbortSignal) {
  if (lstatSync(join(parent, id), { throwIfNoEntry: false })) return
  const original = lstatSync(source, { throwIfNoEntry: false })
  if (!original) return
  if (!original.isDirectory()) deny()
  const temp = `init-${randomUUID()}`
  const files = pluginFiles(parent, temp)
  try {
    for (const item of await readdir(source, { withFileTypes: true })) {
      if (!item.isFile() || !item.name.endsWith('.json') || !name.safeParse(item.name).success) continue
      const text = packageText(source, item.name, maxBytes)
      await files({ op: 'write', name: item.name, text }, signal)
    }
    await rename(join(parent, temp), join(parent, id))
  } catch (error) {
    await rm(join(parent, temp), { recursive: true, force: true })
    throw error
  }
}
