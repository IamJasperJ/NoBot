import type { Account, Session } from '../../shared/accounts.ts'
import type { WorkspaceChange } from '../../shared/activity.ts'
import { ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import type { Downloader } from '../imports/remote.ts'
import { loadPlugins } from '../plugins/directory.ts'
import { registerScripts } from '../plugins/scripts.ts'
import { createVault, type Vault } from '../providers/credentials.ts'
import { createCatalog } from '../providers/models.ts'
import { type SharedModels, sharedModels } from '../providers/shared.ts'
import { logFailure } from '../runtime/log.ts'
import { openLocalDatabase, privateDirectory } from '../storage/database.ts'
import { createWorkspace } from './workspace.ts'

type Workspace = ReturnType<typeof createWorkspace>
type Lease = { session: string; controller: AbortController; done: PromiseWithResolvers<void> }
type Entry = { ready: Promise<Workspace>; leases: Set<Lease>; last: number; workspace?: Workspace }
const idleMs = 35 * 60_000

// Each account owns one set of routes, caches, model instances, running tasks and plugin grants.
// Only the administrator uses the original root databases. No file is copied or moved on adoption.
export class Workspaces {
  notify?: (account: string, resource: WorkspaceChange) => void
  private readonly root: string
  private readonly pluginDir?: string
  private readonly downloader: Downloader
  private readonly owner: Vault
  readonly shared: SharedModels
  private readonly spaces = new Map<string, Entry>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly reaper: NodeJS.Timeout
  constructor(root: string, downloader: Downloader, pluginDir?: string) {
    this.root = root
    this.pluginDir = pluginDir
    this.downloader = downloader
    this.owner = createVault(root)
    this.shared = sharedModels(this.owner)
    this.reaper = setInterval(() => {
      for (const [id, entry] of this.spaces) {
        if (!entry.workspace || entry.leases.size || Date.now() - entry.last < idleMs) continue
        if (entry.workspace.jobs.pendingRuns().length || entry.workspace.auth.get()?.status === 'waiting') continue
        this.release(id, entry)
      }
    }, 60_000).unref()
  }

  private async create(user: Account) {
    const directory = privateDirectory(privateDirectory(this.root, 'users'), user.id)
    const home = user.admin ? this.root : directory
    const vault = user.admin ? this.owner : createVault(home)
    const catalog = createCatalog(vault, { shared: this.shared, userId: user.id, restricted: !user.admin })
    const workspace = createWorkspace(new ChatStore(openLocalDatabase('nobot', home), catalog), this.downloader)
    try {
      workspace.jobs.activity.notify = (resource) => this.notify?.(user.id, resource)
      workspace.plugins.issues = await loadPlugins(workspace.plugins, {
        directory: this.pluginDir,
        directPanels: new Set(['tavern-bridge']),
        contextPanels: new Set(['story-summary']),
        data: privateDirectory(directory, 'plugins'),
        admin: user.admin,
      })
      await registerScripts(workspace.plugins)
      return workspace
    } catch (error) {
      await workspace.close()
      if (!user.admin) await vault.close()
      throw error
    }
  }

  private acquire(user: Account) {
    const existing = this.spaces.get(user.id)
    if (existing) return existing
    const previous = this.closing.get(user.id)
    const ready = previous ? previous.then(() => this.create(user)) : this.create(user)
    const entry: Entry = { ready, leases: new Set(), last: Date.now() }
    this.spaces.set(user.id, entry)
    ready.then(
      (workspace) => {
        entry.workspace = workspace
      },
      () => {
        if (this.spaces.get(user.id) === entry) this.spaces.delete(user.id)
      },
    )
    return entry
  }

  async dispatch(session: Session, request: Request) {
    const entry = this.acquire(session.account)
    const controller = new AbortController()
    const lease: Lease = { session: session.id, controller, done: Promise.withResolvers<void>() }
    entry.leases.add(lease)
    const finish = () => {
      entry.leases.delete(lease)
      entry.last = Date.now()
      lease.done.resolve()
    }
    const valid = () => !controller.signal.aborted && Date.now() < session.expiresAt
    let streaming = false
    try {
      const space = await entry.ready
      if (!valid()) throw new DomainError('SESSION_EXPIRED')
      const signal = AbortSignal.any([request.signal, controller.signal])
      // The Node adapter supplies a lazy Request. Forward the stream once, without account cookies or authorization headers.
      const headers = new Headers()
      for (const name of [
        'content-type',
        'content-length',
        'transfer-encoding',
        'sec-fetch-dest',
        'range',
        'x-nobot-run',
        'x-nobot-display',
        'if-none-match',
      ]) {
        const value = request.headers.get(name)
        if (value !== null) headers.set(name, value)
      }
      const tab = request.headers.get('x-nobot-tab')
      if (tab !== null) {
        // Only this dispatcher supplies the authenticated session prefix to a workspace.
        headers.set('x-nobot-tab', `${session.id}:${tab}`)
        for (const name of ['x-nobot-world', 'x-nobot-chat']) {
          const value = request.headers.get(name)
          if (value !== null) headers.set(name, value)
        }
      }
      const init = { method: request.method, headers, body: request.body, signal, duplex: 'half' as const }
      const result = await space.app.fetch(new Request(request.url, init))
      if (!valid()) {
        await result.body?.cancel()
        throw new DomainError('SESSION_EXPIRED')
      }
      // Hold the workspace until long reads finish. Revocation closes both events and history exports.
      if (
        result.body &&
        (result.headers.get('content-type')?.includes('text/event-stream') || result.headers.has('content-disposition'))
      ) {
        const pipe = new TransformStream<Uint8Array, Uint8Array>()
        const timer = setTimeout(() => controller.abort(), session.expiresAt - Date.now()).unref()
        const cleanup = () => {
          clearTimeout(timer)
          finish()
        }
        void result.body.pipeTo(pipe.writable, { signal }).then(cleanup, cleanup)
        streaming = true
        return new Response(pipe.readable, { headers: result.headers, status: result.status })
      }
      return result
    } finally {
      if (!streaming) finish()
    }
  }

  revoke(account: string, session?: string) {
    const entry = this.spaces.get(account)
    if (!entry) return
    if (!session) return this.release(account, entry)
    for (const lease of entry.leases) if (lease.session === session) lease.controller.abort()
  }

  private release(id: string, entry: Entry) {
    this.spaces.delete(id)
    for (const lease of entry.leases) lease.controller.abort()
    const dispose = async () => {
      const workspace = await entry.ready
      await Promise.all(Array.from(entry.leases, (lease) => lease.done.promise))
      try {
        await workspace.close()
      } finally {
        if (workspace.store.catalog.vault !== this.owner) await workspace.store.catalog.vault.close()
      }
    }
    const task = dispose()
      .catch((error) => logFailure({ event: 'server.workspace_close_failed' }, error))
      .then(() => {
        if (this.closing.get(id) === task) this.closing.delete(id)
      })
    this.closing.set(id, task)
  }

  async close() {
    clearInterval(this.reaper)
    for (const [id, entry] of this.spaces) this.release(id, entry)
    await Promise.all(this.closing.values())
    await this.owner.close()
  }
}
