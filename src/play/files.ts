import type { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { NewRoster } from '../characters/persona.ts'
import { type CardRemoval, type CardRemovalResult, publishCardRemoval, removeCard } from '../characters/removal.ts'
import type { ChatOptions } from '../chats/group.ts'
import { publishRemoval, type RemovalResult, type RemovalTarget } from '../chats/removal.ts'
import { type RestoreRequest, restoreVersion } from '../chats/restore.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import type { ErrorCode } from '../i18n/en.ts'
import { Conflict, DomainError, translator } from '../i18n/index.ts'
import type { LocationData } from '../worlds/atlas.ts'
import { worldRules } from '../worlds/world.ts'
import { type ChatImportReport, readConversations } from './exchange.ts'
import { type ForkRequest, forkChat } from './fork.ts'

export interface NewChat {
  roster: NewRoster
  options: Partial<ChatOptions>
  location?: LocationData
  history?: string
  greeting?: number | null
  swipes?: boolean
}

type ChatJob =
  | { kind: 'fork'; request: ForkRequest }
  | { kind: 'restore'; request: RestoreRequest }
  | { kind: 'import'; worldId: number; request: NewChat }
  | { kind: 'remove'; chat: ChatCursor; target: RemovalTarget }
export type HistoryJob = ChatJob | { kind: 'card'; request: CardRemoval }
type WriteResult = (RemovalResult & { additional?: ChatCursor[] }) | CardRemovalResult
type Result = WriteResult | { code: ErrorCode; conflict: boolean }

export function createAndSelect(store: ChatStore, worldId: number, data: NewChat) {
  const histories =
    data.history === undefined ? [] : readConversations(data.history, data.swipes ?? worldRules(worldId).allowBranches)
  if (histories.length > 1 && data.location) throw new DomainError('INVALID_CHAT_FORMAT')
  return store.transaction(() => {
    const create = (history?: (typeof histories)[number], index = 0) => {
      let title = data.options.title ?? history?.title
      if (histories.length > 1) title = `${(title ?? history!.report.format!).slice(0, 110)} #${index + 1}`
      return store.start(
        worldId,
        data.roster,
        { ...data.options, title },
        data.greeting,
        history?.messages,
        history?.state,
      )
    }
    const chats = histories.length ? histories.map(create) : [create()]
    const chat = chats[0]!
    if (data.location) store.atlas.edit(chat, data.location, 0)
    store.activate(worldId, chat.id)
    const importReport = histories[0]?.report
    if (importReport && chats.length > 1) importReport.sessions = chats.length
    return { cursor: importReport ? { ...chat, importReport } : chat, additional: chats.slice(1) }
  })
}

// Workers return committed changes or known error codes without copying chat text to the server.
function background(file: string, job: HistoryJob) {
  return new Promise<WriteResult>((resolve, reject) => {
    const worker = new Worker(new URL('./history-worker.ts', import.meta.url), {
      workerData: { file, job },
      execArgv: [],
      env: {},
    })
    let result: Result | undefined
    worker.once('message', (message: Result) => {
      result = message
    })
    worker.once('error', reject)
    worker.once('exit', (status) => {
      if (status !== 0 || !result) reject(new DomainError('HISTORY_WRITE_FAILED'))
      else if (!('code' in result)) resolve(result)
      else reject(result.conflict ? new Conflict(result.code) : new DomainError(result.code))
    })
  })
}

export class ChatFiles {
  private readonly store: ChatStore
  private readonly db: DatabaseSync
  private pending?: Promise<WriteResult>
  private readonly removingIds = new Set<number>()

  constructor(store: ChatStore, db: DatabaseSync) {
    this.store = store
    this.db = db
  }

  get busy() {
    return this.pending !== undefined
  }

  async drain() {
    if (this.pending) await Promise.allSettled([this.pending])
  }

  async create(worldId: number, data: NewChat): Promise<ChatCursor & { importReport?: ChatImportReport }> {
    const file = this.db.location()
    if (!file || data.history === undefined || data.history.length < 65536)
      return createAndSelect(this.store, worldId, data).cursor
    return this.run({ kind: 'import', worldId, request: data }, file)
  }

  async fork(chat: ChatCursor, anchor = chat.leaf, title?: string, alternativeId?: number) {
    if (!worldRules(chat.worldId).allowBranches) throw new DomainError('BRANCHING_DISABLED')
    if (!anchor) throw new DomainError('CHAT_EMPTY')
    const messageId = alternativeId ?? anchor
    const t = translator(() => this.store.preferences.read().language)
    const name =
      title === undefined ? `${this.store.options(chat).title.slice(0, 88)} · ${t('分支')} ${messageId}` : title.trim()
    if (!name || name.length > 120) throw new DomainError('INVALID_CHAT_TITLE')
    const file = this.db.location()
    const large =
      file &&
      this.db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND id<=? LIMIT 1 OFFSET 1000').get(chat.id, messageId)
    const request = { chat, messageId, title: name, anchor: alternativeId === undefined ? undefined : anchor }
    return this.run({ kind: 'fork', request }, large ? file : null)
  }

  restore(request: RestoreRequest) {
    return this.run({ kind: 'restore', request }, this.db.location())
  }

  removing(chat: ChatCursor) {
    return this.removingIds.has(chat.id)
  }

  async remove(chat: ChatCursor, target: RemovalTarget) {
    const file = this.db.location()
    const from = target.mode === 'chat' ? 0 : target.mode === 'messages' ? Math.min(...target.ids) : target.id
    if (
      !file ||
      !this.db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND id>=? LIMIT 1 OFFSET 1000').get(chat.id, from)
    )
      return this.store.remove(chat, target)
    return this.run({ kind: 'remove', chat, target }, file)
  }

  async removeCard(request: CardRemoval, chatIds: number[]) {
    const result = await this.write({ kind: 'card', request }, this.db.location(), chatIds)
    if (!('deleted' in result)) throw new DomainError('HISTORY_WRITE_FAILED')
    publishCardRemoval(this.store.hooks, result)
    return result
  }

  // SQLite serializes writes. Keep one bulk job per store and never wait for a worker inside a transaction.
  private async write(job: HistoryJob, file: string | null, ids: number[]) {
    if (this.db.isTransaction || this.pending) throw new Conflict('HISTORY_WRITE_BUSY')
    try {
      for (const id of ids) this.removingIds.add(id)
      if (file) this.pending = background(file, job)
      else if (job.kind === 'card') this.pending = Promise.resolve(removeCard(this.db, job.request))
      else if (job.kind === 'restore') this.pending = Promise.resolve({ cursor: restoreVersion(this.db, job.request) })
      else if (job.kind === 'fork') this.pending = Promise.resolve({ cursor: forkChat(this.db, job.request) })
      else throw new DomainError('HISTORY_WRITE_FAILED')
      return await this.pending
    } finally {
      this.pending = undefined
      this.removingIds.clear()
    }
  }

  private async run(job: ChatJob, file: string | null) {
    const result = await this.write(job, file, job.kind === 'remove' ? [job.chat.id] : [])
    if (!('cursor' in result)) throw new DomainError('HISTORY_WRITE_FAILED')
    const { cursor } = result
    if (job.kind === 'remove') {
      publishRemoval(this.store.hooks, job.target, result)
      return cursor
    }
    const { worldId, id: chatId } = cursor
    this.store.hooks.emit('chat.selected', { worldId, chatId })
    for (const { id: chatId, revision, leaf } of [cursor, ...(result.additional ?? [])]) {
      this.store.hooks.emit('chat.changed', {
        worldId,
        chatId,
        revision,
        leaf,
        ...(job.kind === 'fork'
          ? { change: 'forked', sourceChatId: job.request.chat.id, sourceMessageId: job.request.messageId }
          : { change: 'imported' }),
      })
      if (job.kind === 'import') {
        if (job.request.options.promptPreset !== undefined)
          this.store.hooks.emit('preset.bound', { worldId, chatId, presetId: job.request.options.promptPreset })
        if (job.request.location) this.store.hooks.emit('atlas.changed', { worldId, chatId, change: 'location' })
      }
    }
    return cursor
  }
}
