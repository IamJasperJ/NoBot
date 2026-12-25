import { once } from 'node:events'
import type { AuthInteraction } from '@earendil-works/pi-ai'
import { DomainError } from '../i18n/index.ts'
import { getDeviceId } from './credentials.ts'
import { models, supportsLogin } from './models.ts'

export const usageLink = 'https://chatgpt.com/settings/usage'

// The caller handles authorization events and displays links or device codes.
function interaction(signal: AbortSignal, notify: AuthInteraction['notify']): AuthInteraction {
  return {
    signal,
    notify,
    async prompt(prompt) {
      if (prompt.type === 'select' && prompt.options.some((option) => option.id === 'device_code')) {
        return 'device_code'
      }
      if (prompt.type === 'manual_code') {
        // Pi also accepts manual input. Use only the callback to keep codes out of chat history.
        const stop = prompt.signal ?? signal
        stop.throwIfAborted()
        await once(stop, 'abort')
        throw stop.reason
      }
      throw new DomainError('UNSUPPORTED_LOGIN_METHOD')
    },
  }
}

export async function login(provider: string, notify: AuthInteraction['notify'], cancel?: AbortSignal) {
  if (!supportsLogin(provider)) throw new DomainError('UNSUPPORTED_LOGIN_PROVIDER')
  const host = process.env.PI_OAUTH_CALLBACK_HOST
  if (provider === 'openai' && host && host !== '127.0.0.1') {
    throw new DomainError('OAUTH_CALLBACK_HOST_INVALID')
  }

  const timeout = AbortSignal.timeout(15 * 60_000)
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout
  try {
    await models.login(provider, 'oauth', interaction(signal, notify), { agentName: 'NoBot', getDeviceId })
  } catch (error) {
    // Provider errors may include callback parameters or tokens. Never print the raw error.
    if (signal.aborted) throw new DomainError('LOGIN_CANCELLED')
    if (error instanceof Error && error.message.startsWith('Port 1455 is in use')) {
      throw new DomainError('OAUTH_PORT_UNAVAILABLE')
    }
    throw new DomainError('LOGIN_FAILED')
  }
}

export async function logout(provider: string) {
  if (!supportsLogin(provider)) throw new DomainError('UNSUPPORTED_LOGOUT_PROVIDER')
  await models.logout(provider)
}
