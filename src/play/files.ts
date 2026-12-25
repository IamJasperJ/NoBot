import type { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { NewRoster } from '../characters/persona.ts'
import type { ChatOptions } from '../chats/group.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import type { ErrorCode } from '../i18n/en.ts'
import { Conflict, DomainError, translator } from '../i18n/index.ts'
import type { LocationData } from '../worlds/atlas.ts'
import { worldRules } from '../worlds/world.ts'
import { readChatFile } from './exchange.ts'
import { type ForkRequest, forkChat } from './fork.ts'

export interface NewChat {
  roster: NewRoster
  options: Partial<ChatOptions>
  location?: LocationData
  history?: string
  greeting?: number | null
  swipes?: boolean
}

export type HistoryJob = { kind: 'fork'; request: ForkRequest } | { kind: 'import'; worldId: number; request: NewChat }
type Result = { cursor: ChatCursor } | { code: ErrorCode; conflict: boolean }

export function createAndSelect(store: ChatStore, worldId: number, data: NewChat) {
  const history =
    data.history === undefined
      ? undefined
      : readChatFile(data.history, data.swipes ?? worldRules(worldId).allowBranches)
  const options =
    history?.title && data.options.title === undefined ? { ...data.options, title: history.title } : data.options
  return store.transaction(() => {
    const chat = store.start(worldId, data.roster, options, data.greeting, history?.messages)
    if (data.location) store.atlas.edit(chat, data.location, 0)
    store.activate(worldId, chat.id)
    return chat
  })
}

// Only the committed cursor or a known error code returns to the server. A bulk copy never replays messages.
function background(file: string, job: HistoryJob) {
  return new Promise<ChatCursor>((resolve, reject) => {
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
      else if ('cursor' in result) resolve(result.cursor)
      else reject(result.conflict ? new Conflict(result.code) : new DomainError(result.code))
    })
  })
}

export class ChatFiles {
  private readonly store: ChatStore
  private readonly db: DatabaseSync
  private pending?: Promise<ChatCursor>

  constructor(store: ChatStore, db: DatabaseSync) {
    this.store = store
    this.db = db
  }

  async drain() {
    if (this.pending) await Promise.allSettled([this.pending])
  }

  async create(worldId: number, data: NewChat) {
    const file = this.db.location()
    if (!file || data.history === undefined || data.history.length < 65536)
      return createAndSelect(this.store, worldId, data)
    return this.run({ kind: 'import', worldId, request: data }, file)
  }

  async fork(chat: ChatCursor, messageId = chat.leaf, title?: string) {
    if (!worldRules(chat.worldId).allowBranches) throw new DomainError('BRANCHING_DISABLED')
    if (!messageId) throw new DomainError('CHAT_EMPTY')
    const t = translator(() => this.store.preferences.read().language)
    const name =
      title === undefined ? `${this.store.options(chat).title.slice(0, 88)} · ${t('分支')} ${messageId}` : title.trim()
    if (!name || name.length > 120) throw new DomainError('INVALID_CHAT_TITLE')
    const file = this.db.location()
    const large =
      file &&
      this.db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND id<=? LIMIT 1 OFFSET 1000').get(chat.id, messageId)
    return this.run({ kind: 'fork', request: { chat, messageId, title: name } }, large ? file : null)
  }

  // SQLite serializes writes. Keep one bulk job per store and never wait for a worker inside a transaction.
  private async run(job: HistoryJob, file: string | null) {
    if (this.db.isTransaction || this.pending) throw new Conflict('HISTORY_WRITE_BUSY')
    try {
      if (file) this.pending = background(file, job)
      else if (job.kind === 'fork') this.pending = Promise.resolve(forkChat(this.db, job.request))
      else throw new DomainError('HISTORY_WRITE_FAILED')
      const cursor = await this.pending
      const { worldId, id: chatId, revision, leaf } = cursor
      this.store.hooks.emit('chat.selected', { worldId, chatId })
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
      return cursor
    } finally {
      this.pending = undefined
    }
  }
}
