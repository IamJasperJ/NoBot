import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { ImageTask } from '../../shared/image-tasks.ts'
import {
  actionInput,
  actionOptions,
  pluginId,
  pluginValues,
  resolveValues,
  visibleSetting,
} from '../../shared/plugins.ts'
import type { ChatCursor } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import type { PluginHost } from '../plugins/host.ts'
import { cursor, id, input, key, pageSize, rev, type Services, sendPage, uuid } from './input.ts'

const submission = actionOptions.extend({
  revision: rev,
  parameters: pluginValues.optional(),
  edited: z.boolean().optional(),
  repeat: z.boolean().optional(),
  requestText: actionInput.optional(),
  command: z.boolean().optional(),
  messageId: id.optional(),
  input: actionInput.optional(),
  id: key.optional(),
  retryTicket: key.optional(),
})
type Job = { chatId: number; task: ImageTask; controller: AbortController }

// Manage jobs independently for each account's workspace. Switching chats or closing the browser connection must not cancel a submitted image-generation job.
export function imageRoutes(app: Hono, host: PluginHost, services: Services) {
  const { store, t } = services
  const images = store.generatedImages
  const jobs = new Map<string, Job>()
  const root = '/api/worlds/:world/chats/:chat'
  const feed = `${root}/generated-images`

  function visible(chat: ChatCursor, job: Job) {
    return job.chatId === chat.id && images.visible(chat, job.task.anchorId, job.task.messageId)
  }

  app.get(feed, (c) => {
    const chat = cursor(c, services)
    const tasks = [...jobs.values()].filter((job) => visible(chat, job)).map((job) => job.task)
    // While all waiting jobs are still present, do not resend prompts and parameters for every historical image.
    const watching = c.req.query('watch')?.split(',')
    if (watching?.every((ticket) => tasks.some((task) => task.ticket === ticket))) return c.json({ tasks })
    return c.json({ images: images.list(chat), tasks })
  })

  app.get(`${feed}/gallery/:character`, (c) => {
    const chat = cursor(c, services)
    const character = key.parse(c.req.param('character'))
    if (
      !store.participants.summary(chat).some((member) => member.characterId === character && member.controller === 'ai')
    )
      throw new DomainError('INVALID_ACTOR')
    const plugin = pluginId.parse(c.req.query('plugin'))
    const limit = pageSize.parse(c.req.query('limit'))
    const after = z.coerce.number().int().positive().optional().parse(c.req.query('after'))
    return sendPage(c, images.gallery(chat, character, plugin, limit + 1, after), limit)
  })

  app.delete(`${feed}/tasks/:id`, (c) => {
    const chat = cursor(c, services)
    const job = jobs.get(uuid(c))
    if (job && visible(chat, job)) {
      jobs.delete(job.task.ticket)
      job.controller.abort()
    }
    return c.json({ ok: true })
  })

  app.delete(`${feed}/:id`, (c) => {
    const chat = cursor(c, services)
    const target = uuid(c)
    if ([...jobs.values()].some((job) => job.task.id === target && visible(chat, job)))
      throw new Conflict('IMAGE_TASK_BUSY')
    return c.json(images.remove(chat, target))
  })

  app.put(`${feed}/:id`, async (c) => {
    const { index } = await input(c, z.strictObject({ index: rev }))
    return c.json(images.select(cursor(c, services), uuid(c), index))
  })

  app.post(`${root}/plugin-actions/:pluginId/:actionId/images`, async (c) => {
    const data = await input(c, submission)
    const chat = cursor(c, services, data.revision)
    const plugin = pluginId.parse(c.req.param('pluginId'))
    const action = pluginId.parse(c.req.param('actionId'))
    return c.json(submit(chat, plugin, action, data), 202)
  })

  host.submitImage = (plugin, action, chatId, worldId, actor, value) => {
    const chat = store.cursor(chatId, worldId)
    submit(chat, plugin, action, { revision: chat.revision, input: value, actor }, true)
    services.jobs.imageQueued(chat)
  }

  function submit(
    chat: ChatCursor,
    plugin: string,
    action: string,
    data: z.infer<typeof submission>,
    fromTool = false,
  ) {
    const {
      messageId,
      input: value,
      id: target,
      retryTicket,
      parameters,
      edited,
      repeat,
      requestText,
      command,
      revision: _,
      ...options
    } = data
    const placement = messageId ? 'message' : 'chat'
    const tool = host.list().find((p) => p.id === plugin && p.active)
    const spec = tool?.actions.find((a) => a.id === action && a.placement === placement)?.input
    if (
      !tool ||
      !spec?.images ||
      (fromTool && !tool.imageTool) ||
      (requestText &&
        (!spec.intercept ||
          !visibleSetting({ when: spec.intercept }, tool.values, tool.settings) ||
          target ||
          retryTicket ||
          messageId)) ||
      (!value && !options.source) ||
      (options.avatars && !spec.avatars) ||
      (options.overrides &&
        (!resolveValues(tool.settings, options.overrides) ||
          Object.keys(options.overrides).some((k) => !spec.overrides?.includes(k)))) ||
      (options.source && !spec.sources?.includes(options.source))
    )
      throw new DomainError('PLUGIN_ACTION_INVALID')
    if (messageId) store.timeline.actionMessage(chat, messageId)
    const prior =
      target || messageId
        ? images.list(chat).find((item) => (target ? item.id === target : item.messageId === messageId))
        : undefined
    if (prior && (prior.pluginId !== plugin || prior.actionId !== action || prior.messageId !== messageId))
      throw new DomainError('PLUGIN_ACTION_INVALID')
    if (target && !prior) throw new DomainError('MESSAGE_NOT_FOUND')
    const running = [...jobs.values()].filter((job) => job.task.phase !== 'failed' && job.task.ticket !== retryTicket)
    if (
      running.length >= 8 ||
      running.some(
        (job) =>
          job.chatId === chat.id && (job.task.id === prior?.id || (messageId && job.task.messageId === messageId)),
      )
    )
      throw new Conflict('IMAGE_TASK_BUSY')

    const retry = retryTicket ? jobs.get(retryTicket) : undefined
    if (retryTicket && !retry) throw new Conflict('CHAT_REVISION_CONFLICT')
    if (
      retry &&
      ((retry.task.phase !== 'failed' && retry.task.phase !== 'review') ||
        !visible(chat, retry) ||
        retry.task.messageId !== messageId ||
        retry.task.pluginId !== plugin ||
        retry.task.actionId !== action ||
        (target && target !== retry.task.id))
    )
      throw new DomainError('PLUGIN_ACTION_INVALID')
    if (retry?.task.phase === 'review' && !value) throw new DomainError('PLUGIN_ACTION_INVALID')
    if (retry) jobs.delete(retry.task.ticket)
    // Retain the user request, but take scene material from the preceding branch.
    const anchor = requestText ? store.play.append(chat, { kind: 'player', text: requestText }).cursor.leaf : chat.leaf
    const original = prior ?? retry?.task
    const entry = {
      id: original?.id ?? randomUUID(),
      pluginId: plugin,
      actionId: action,
      anchorId: original ? original.anchorId : (messageId ?? anchor),
      messageId,
      createdAt: original?.createdAt ?? Date.now(),
    }
    const origin =
      retry?.task.origin ??
      prior?.rounds[prior.index]?.origin ??
      (fromTool ? 'tool' : requestText ? 'interactive' : command ? 'command' : 'menu')
    const task: ImageTask = {
      ...entry,
      origin,
      ticket: randomUUID(),
      phase: 'prepare',
      value: value ?? '',
      options,
    }
    const controller = new AbortController()
    const { signal } = controller
    for (const old of jobs.values()) {
      if (old.task.phase === 'failed' && old.task.id === entry.id) jobs.delete(old.task.ticket)
    }
    jobs.set(task.ticket, { chatId: chat.id, task, controller })

    async function generate() {
      const { actor, source } = options
      const plan = await host.plan(
        plugin,
        action,
        chat,
        messageId,
        { value, source, actor, parameters, origin, edited, repeat, retry: !!retry, overrides: options.overrides },
        signal,
        (text) => {
          task.value = text
          task.phase = 'rewrite'
        },
      )
      if (plan) {
        task.value = plan.value
        if (plan.overrides) options.overrides = plan.overrides
      } else if (!value && source) {
        const text = await host.prepare(plugin, action, chat, messageId, signal, actor, { source })
        signal.throwIfAborted()
        task.value = [spec?.prefixes?.[source], text].filter(Boolean).join('\n')
        if (source !== 'raw' && spec?.rewrite) {
          task.phase = 'rewrite'
          task.value = await host.prepare(plugin, action, chat, messageId, signal, actor, {
            rewrite: actionInput.parse(task.value),
          })
        }
      }
      signal.throwIfAborted()
      if (!host.list().some((p) => p.id === plugin && p.active && p.revision === tool?.revision))
        throw new Conflict('PLUGIN_SETTINGS_CONFLICT')
      if (!retry && plan?.review) {
        task.phase = 'review'
        return
      }
      task.phase = 'generate'
      const prompt = actionInput.parse(task.value)
      const result = await host.execute(plugin, action, chat, messageId, signal, prompt, options)
      signal.throwIfAborted()
      if (!('images' in result)) return fail(result.text)
      images.append(chat, entry, { value: prompt, options, result, ...(task.origin && { origin: task.origin }) })
      jobs.delete(task.ticket)
    }

    function fail(message: string) {
      task.phase = 'failed'
      task.error = store.catalog.redactKeys(message).slice(0, 500)
      const failures = [...jobs.values()].filter((job) => job.task.phase === 'failed')
      if (failures.length > 12) jobs.delete(failures[0]!.task.ticket)
    }

    void generate().catch((error) => {
      if (!signal.aborted) fail(t(error instanceof DomainError ? error : new DomainError('PLUGIN_ACTION_FAILED')))
    })
    return task
  }
  return {
    busy: () => [...jobs.values()].some(({ task }) => task.phase !== 'failed'),
    close() {
      for (const job of jobs.values()) job.controller.abort()
      jobs.clear()
    },
  }
}
