import type { Session } from '../../../shared/accounts.ts'
import type { WorkspaceChange } from '../../../shared/activity.ts'

// The secret is an HttpOnly cookie. This non-secret binding only detects stale tabs.
let active: Session | undefined
const channel = new BroadcastChannel('nobot.access')
export function currentSession() {
  return active
}
export function sessionURL(path: string) {
  return active ? `${path}${path.includes('?') ? '&' : '?'}_session=${active.id}` : path
}
export function storageKey(key: string) {
  if (!active) throw new Error('Missing account context.')
  return `${key}.${active.account.id}`
}
// Only the owner can adopt unscoped settings written by the previous single-user client.
export function readDeviceSetting(key: string) {
  const scoped = storageKey(key)
  const current = localStorage.getItem(scoped)
  if (current !== null || !active?.account.admin) return current
  const legacy = localStorage.getItem(key)
  if (legacy !== null) {
    localStorage.setItem(scoped, legacy)
    localStorage.removeItem(key)
  }
  return legacy
}

export function replaceSession() {
  channel.postMessage('changed')
  location.reload()
}
export function bindSession(session: Session | undefined, changed: (resource: WorkspaceChange | 'models') => void) {
  active = session
  channel.onmessage = () => location.reload()
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload()
  })
  if (session) {
    const events = new EventSource(sessionURL('/api/access/changes'))
    const check = async () => {
      const response = await fetch('/api/access', { cache: 'no-store' }).catch(() => undefined)
      if (response?.ok && (await response.json()).session?.id !== session.id) location.reload()
    }
    let connected = false
    events.onopen = () => {
      changed('tasks')
      if (connected) {
        changed('plugins')
        changed('media')
      }
      connected = true
    }
    events.onmessage = (event) => {
      if (['tasks', 'plugins', 'media', 'models'].includes(event.data)) changed(event.data)
      if (event.data === 'signed-out') {
        events.close()
        void check()
      }
    }
    events.onerror = () => {
      if (events.readyState === EventSource.CLOSED) void check()
    }
    window.addEventListener('pagehide', () => events.close())
    window.setTimeout(() => location.reload(), Math.max(1000, session.expiresAt - Date.now()))
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void check()
    })
  }
}
