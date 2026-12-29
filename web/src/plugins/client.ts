import { z } from 'zod'
import { type DataPermission, type PluginView, panelCall } from '../../../shared/plugins.ts'
import { isJsonValue } from '../../../shared/variables.ts'
import { type Chat, chatPath, type PanelSession, request } from '../api.ts'
import type { useT } from '../i18n.ts'
import { deviceStorage } from './device.ts'
import { attach, register } from './filters.ts'

const id = z.number().int().positive()
const incoming = z.discriminatedUnion('type', [
  panelCall.extend({ type: z.literal('data'), id }),
  z.strictObject({ type: z.literal('device'), id, args: z.unknown() }),
  z.strictObject({ type: z.literal('filter'), name: z.string(), value: z.unknown() }),
])
type Handlers = {
  confirm: (op: DataPermission, args: unknown) => Promise<boolean>
  refresh: (op: DataPermission) => Promise<void>
  report: (error: unknown) => void
  t: ReturnType<typeof useT>
}

// The host owns the grant. The iframe only receives request IDs and operation results.
export function connectPanel(
  port: MessagePort,
  session: PanelSession,
  plugin: PluginView,
  chat: Chat,
  handlers: Handlers,
) {
  const { t, report } = handlers
  const base = `${chatPath(chat)}/plugins/${plugin.id}`
  const controller = new AbortController()
  const { signal } = controller
  const direct = plugin.panel?.direct
  const device = direct || plugin.panel?.entry ? deviceStorage(plugin.id, session.world, signal) : undefined
  let grant: Promise<{ token: string }> | undefined
  let history: { id: string; messages: object[] } | undefined
  let renewed = 0
  let pending = 0
  let writing = false

  function revoke() {
    void grant?.then(
      ({ token }) => request(`${base}/grants`, 'DELETE', { token }).catch(report),
      () => undefined,
    )
    grant = undefined
    history = undefined
  }
  function authorize() {
    signal.throwIfAborted()
    if (direct && grant && Date.now() - renewed > 25 * 60000) revoke()
    if (!grant) {
      renewed = Date.now()
      grant = request<{ token: string }>(`${base}/grants`, 'POST', {
        revision: plugin.revision,
        permissions: session.permissions,
        preset: session.preset,
      })
      // A failed handshake must not poison the session or replay a write.
      void grant.catch(() => {
        grant = undefined
      })
    }
    return grant
  }
  async function checkDialogue(revision: number) {
    const { token } = await authorize()
    await request(`${base}/dialogue`, 'POST', { token, revision }, signal)
    return { token }
  }
  const filters = plugin.panel?.filters ?? []
  const detach =
    session.permissions.includes('messages.read') && filters.length
      ? attach({
          plugin: plugin.id,
          history: filters.includes('history'),
          preset: !!session.preset,
          port,
          authorize: checkDialogue,
          signal,
          chat: chat.cursor.id,
          t,
        })
      : undefined

  function reply(id: number, result: { error: string } | { value: unknown }) {
    if (!signal.aborted) port.postMessage({ type: 'result', id, ...result })
  }
  async function receive(input: unknown) {
    const message = incoming.safeParse(input)
    if (!message.success) {
      if (input && typeof input === 'object' && 'id' in input && typeof input.id === 'number')
        reply(input.id, { error: t('插件数据访问被拒绝。') })
      else report(new Error(t('插件数据访问被拒绝。')))
      return
    }
    const data = message.data
    if (data.type === 'filter') {
      if (!register(port, filters, data.name, data.value)) report(new Error(t('插件数据访问被拒绝。')))
      return
    }
    if (data.type === 'device') {
      if (!device) return reply(data.id, { error: t('插件数据访问被拒绝。') })
      try {
        reply(data.id, { value: await device(data.args) })
      } catch {
        reply(data.id, { error: t('无法读写本机插件设置。') })
      }
      return
    }
    const { id, op, args, revision } = data
    const write = op.endsWith('.write')
    if (!session.permissions.includes(op) || !isJsonValue(args) || JSON.stringify(args).length > 1024000)
      return reply(id, { error: t('插件数据访问被拒绝。') })
    if (pending >= 12 || (write && writing)) return reply(id, { error: t('请刷新后重试。') })
    pending++
    if (write) writing = true
    try {
      if (write && !direct && !(await handlers.confirm(op, args))) return reply(id, { error: t('已取消') })
      const { token } = await authorize()
      signal.throwIfAborted()
      const previous = history
      const body = { token, revision, op, args, history: op === 'messages.read' ? (previous?.id ?? null) : undefined }
      const response = await request<{ revision: number; result: unknown; history?: string }>(
        `${base}/data`,
        'POST',
        body,
        signal,
      )
      if (response.history) {
        const { result } = response
        if (!result || typeof result !== 'object' || !('messages' in result) || !Array.isArray(result.messages))
          throw new Error(t('无法同步消息。'))
        // Resolve references against the window captured for this request, even when reads overlap.
        const messages = result.messages.map((row) => {
          const item = typeof row === 'number' ? previous?.messages[row] : row
          if (!item || typeof item !== 'object') throw new Error(t('无法同步消息。'))
          return item
        })
        result.messages = messages
        history = { id: response.history, messages }
      }
      if (write) await handlers.refresh(op).catch(report)
      reply(id, { value: { result: response.result, revision: response.revision } })
    } catch (error) {
      reply(id, { error: error instanceof Error && error.message ? error.message : t('插件数据访问被拒绝。') })
    } finally {
      pending--
      if (write) writing = false
    }
  }
  return {
    receive,
    close: () => {
      controller.abort()
      detach?.()
      revoke()
    },
  }
}
