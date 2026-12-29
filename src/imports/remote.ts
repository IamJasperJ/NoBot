import { DomainError } from '../i18n/index.ts'
import { type ImportOptions, importPolicy } from './policy.ts'
import { type Download, downloadSource, resolveSource } from './providers.ts'
import { createRemoteFetch } from './transport.ts'

export function createDownloader(options: ImportOptions = {}) {
  const policy = importPolicy(options)

  // A single deadline covers metadata, media and redirects. No database transaction waits for the network.
  async function download<T extends Download['kind']>(kind: T, value: string, parent: AbortSignal) {
    const source = resolveSource(value, policy.direct)
    if (source.kind !== kind) throw new DomainError('IMPORT_KIND_MISMATCH')
    const timeout = AbortSignal.timeout(30000)
    const signal = AbortSignal.any([parent, timeout])
    try {
      signal.throwIfAborted()
      const file = await downloadSource(source, createRemoteFetch(signal, policy))
      signal.throwIfAborted()
      if (file.kind !== kind) throw new DomainError('IMPORT_KIND_MISMATCH')
      return file as Extract<Download, { kind: T }>
    } catch (error) {
      if (parent.aborted) throw new DomainError('REQUEST_CANCELLED')
      if (timeout.aborted) throw new DomainError('IMPORT_TIMEOUT')
      throw error
    }
  }

  return {
    character: (value: string, signal: AbortSignal) => download('character', value, signal),
    book: (source: string, signal: AbortSignal) => download('lorebook', source, signal),
  }
}

export type Downloader = ReturnType<typeof createDownloader>
