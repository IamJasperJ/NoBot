import { randomUUID } from 'node:crypto'
import { DomainError, type Translator } from '../i18n/index.ts'
import type { ModelCatalog } from '../providers/models.ts'
import { login, logout } from '../providers/oauth.ts'
import { logFailure } from './log.ts'

export interface LoginState {
  id: string
  provider: string
  status: 'waiting' | 'success' | 'failed' | 'cancelled'
  url?: string
  code?: string
  error?: string
}

// Only authorization URLs and device codes reach the client. Pi handles credential storage and refresh.
export class LoginManager {
  private readonly t: Translator
  private readonly catalog: ModelCatalog
  constructor(t: Translator, catalog: ModelCatalog) {
    this.catalog = catalog
    this.t = t
  }
  private pending?: { state: LoginState; controller: AbortController; finished: Promise<void> }

  start(provider: string) {
    if (this.pending?.state.status === 'waiting') throw new DomainError('LOGIN_IN_PROGRESS')
    const controller = new AbortController()
    const state: LoginState = { id: randomUUID(), provider, status: 'waiting' }
    const finished = login(
      provider,
      (event) => {
        if (event.type === 'auth_url') state.url = event.url
        if (event.type === 'device_code') {
          state.url = event.verificationUri
          state.code = event.userCode
        }
      },
      controller.signal,
      this.catalog,
    )
      .then(
        () => {
          state.status = 'success'
        },
        (error: unknown) => {
          state.status = controller.signal.aborted ? 'cancelled' : 'failed'
          if (state.status === 'failed') logFailure({ event: 'oauth.login_failed' }, error)
          state.error = this.t(error instanceof Error ? error : '授权失败。')
        },
      )
      .finally(() => {
        delete state.url
        delete state.code
      })
    this.pending = { state, controller, finished }
    return state
  }

  get(id?: string) {
    const state = this.pending?.state
    if (id && state?.id !== id) throw new DomainError('LOGIN_EXPIRED')
    return state
  }

  async stop(id?: string) {
    this.get(id)
    this.pending?.controller.abort()
    await this.pending?.finished
  }

  async logout(provider: string) {
    if (this.pending?.state.provider === provider) await this.stop()
    await logout(provider, this.catalog)
  }
}
