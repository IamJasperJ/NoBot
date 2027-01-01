import { z } from 'zod'
import { panelDraftRequest } from '../../../shared/drafts.ts'
import {
  type DataPermission,
  type PluginView,
  panelCall,
  promptPermissions,
  snapshotRequest,
} from '../../../shared/plugins.ts'
import type { PromptAnswer } from '../../../shared/prompt-channel.ts'
import { isJsonValue } from '../../../shared/variables.ts'
import type { Delivery } from '../../../src/plugins/prompt-channel.ts'
import { type Chat, chatPath, type PanelSession, request } from '../api.ts'
import type { useT } from '../i18n.ts'
import { deviceStorage } from './device.ts'
import { attach, type OpenPrompt, previewing, register } from './filters.ts'

const id = z.number().int().positive()
const incoming = z.discriminatedUnion('type', [
  snapshotRequest.extend({ type: z.literal('snapshot'), id }),
  panelCall.extend({ type: z.literal('data'), id }),
  z.strictObject({ type: z.literal('device'), id, args: z.unknown() }),
  z.strictObject({ type: z.literal('filter'), name: z.string(), value: z.unknown() }),
])
type Handlers = {
  confirm: (op: DataPermission, args: unknown, profiles?: (enabled: boolean) => void) => Promise<boolean>
  refresh: (op: DataPermission) => Promise<void>
  report: (error: unknown) => void
  restart: () => void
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
  const contextAutomation = plugin.panel?.contextAutomation
  const namespace = chat.scriptPreset?.restricted && session.preset ? `${plugin.id}/${session.preset}` : plugin.id
  const device = direct || plugin.panel?.entry ? deviceStorage(namespace, session.world, signal) : undefined
  let grant: Promise<{ token: string }> | undefined
  let history: { id: string; messages: object[] } | undefined
  let renewed = 0
  let pending = 0
  let writing = false
  let draft: AbortController | undefined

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
    if ((direct || contextAutomation) && grant && Date.now() - renewed > 25 * 60000) revoke()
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
  async function checkDialogue(revision: number, signal: AbortSignal) {
    const { token } = await authorize()
    await request(`${base}/dialogue`, 'POST', { token, revision }, signal)
    return { token }
  }
  // The ticket is scoped to one preview or generation. Never share an
  // outstanding reply or a polling loop across turns, speakers or panels.
  const openPrompt: OpenPrompt = async (revision, signal, handle) => {
    const { token } = await authorize()
    const path = `${base}/prompt-channel`
    const { id } = await request<{ id: string }>(path, 'POST', { token, revision }, signal)
    async function serve() {
      let reply: { id: string; value: PromptAnswer | null } | undefined
      while (!signal.aborted) {
        const frame = await request<Delivery>(`${path}/${id}`, 'POST', { token, revision, reply }, signal)
        reply = undefined
        if ('done' in frame) return
        if ('waiting' in frame) continue
        const value = await handle(frame.value, id, frame.revision).catch((error) => {
          if (!signal.aborted) report(error)
          return null
        })
        reply = { id: frame.id, value }
      }
    }
    void serve()
      .catch((error) => {
        if (!signal.aborted) report(error)
      })
      .finally(() => port.postMessage({ type: 'event', name: 'prompt.closed', detail: { turn: id } }))
    return { token, id }
  }
  const filters =
    plugin.panel?.filters?.filter((f) =>
      session.permissions.includes(f === 'injections' ? 'prompt.inject' : 'messages.read'),
    ) ?? []
  const detach = filters.length
    ? attach({
        plugin: plugin.id,
        history: filters.includes('history'),
        preset: session.preset,
        world: session.world,
        openPrompt:
          direct &&
          plugin.panel?.start === 'preset' &&
          session.preset &&
          promptPermissions.every((p) => session.permissions.includes(p))
            ? openPrompt
            : undefined,
        port,
        authorize: checkDialogue,
        grantInjections: session.permissions.includes('prompt.inject') ? authorize : undefined,
        restart: handlers.restart,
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
    if (data.type === 'snapshot') {
      const { id, keys, revision } = data
      if (pending >= 12 || keys.some((k) => !session.permissions.includes(`${k}.read`)))
        return reply(id, { error: t('插件数据访问被拒绝。') })
      pending++
      try {
        const { token } = await authorize()
        const value = await request(`${base}/snapshot`, 'POST', { token, keys, revision }, signal)
        reply(id, { value })
      } catch (error) {
        reply(id, { error: error instanceof Error ? error.message : t('插件数据访问被拒绝。') })
      } finally {
        pending--
      }
      return
    }
    if (data.type === 'device') {
      if (!device || previewing(port)) return reply(data.id, { error: t('插件数据访问被拒绝。') })
      try {
        reply(data.id, { value: await device(data.args) })
      } catch {
        reply(data.id, { error: t('无法读写本机插件设置。') })
      }
      return
    }
    const { id, op, args, revision } = data
    if (op === 'generation.draft') {
      if (!session.permissions.includes(op) || previewing(port)) return reply(id, { error: t('插件数据访问被拒绝。') })
      if (z.strictObject({ cancel: z.literal(true) }).safeParse(args).success) {
        const running = !!draft
        draft?.abort()
        return reply(id, { value: { result: running, revision } })
      }
      const value = panelDraftRequest.safeParse(args)
      if (
        !value.success ||
        (value.data.mode === 'context' && (contextAutomation || !session.permissions.includes('messages.read')))
      )
        return reply(id, { error: t('插件数据访问被拒绝。') })
      if (draft || writing) return reply(id, { error: t('请刷新后重试。') })
      draft = new AbortController()
      const requestSignal = AbortSignal.any([draft.signal, signal])
      try {
        let includeProfiles = false
        const profiles =
          value.data.mode === 'context'
            ? (enabled: boolean) => {
                includeProfiles = enabled
              }
            : undefined
        const preauthorized = contextAutomation && value.data.mode === 'raw'
        if ((!preauthorized && !(await handlers.confirm(op, value.data, profiles))) || requestSignal.aborted)
          return reply(id, { error: t('已取消') })
        const { token } = await authorize()
        if (previewing(port)) return reply(id, { error: t('插件数据访问被拒绝。') })
        const args = includeProfiles ? { ...value.data, includeProfiles: true } : value.data
        const response = await request(`${base}/draft`, 'POST', { token, revision, args, details: true }, requestSignal)
        reply(id, { value: response })
      } catch (error) {
        reply(id, {
          error: requestSignal.aborted
            ? t('已取消')
            : error instanceof Error && error.message
              ? error.message
              : t('请求失败'),
        })
      } finally {
        draft = undefined
      }
      return
    }
    const write = op.endsWith('.write')
    if (
      (write && (previewing(port) || draft)) ||
      !session.permissions.includes(op) ||
      !isJsonValue(args) ||
      JSON.stringify(args).length > 1024000
    )
      return reply(id, { error: t('插件数据访问被拒绝。') })
    if (pending >= 12 || (write && writing)) return reply(id, { error: t('请刷新后重试。') })
    pending++
    if (write) writing = true
    try {
      const preauthorized = direct || (contextAutomation && op === 'context.write')
      if (write && !preauthorized && !(await handlers.confirm(op, args))) return reply(id, { error: t('已取消') })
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
