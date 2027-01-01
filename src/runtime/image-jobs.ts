import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { executing, type ImageTask } from '../../shared/image-tasks.ts'
import { actionInput, actionOptions, pluginValues, visibleSetting } from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { isNavigation } from '../hooks/bus.ts'
import { Conflict, DomainError, type Translator } from '../i18n/index.ts'
import { checkOverrides } from '../plugins/configuration.ts'
import type { PluginHost } from '../plugins/host.ts'
import type { Generations } from './generations.ts'

export const submission = actionOptions.extend({
  revision: z.number().int().nonnegative(),
  pluginRevision: z.number().int().nonnegative().optional(),
  parameters: pluginValues.optional(),
  edited: z.boolean().optional(),
  repeat: z.boolean().optional(),
  requestText: actionInput.optional(),
  command: z.boolean().optional(),
  messageId: z.number().int().positive().optional(),
  input: actionInput.optional(),
  id: z.string().uuid().optional(),
  retryTicket: z.string().uuid().optional(),
})

type Job = {
  chat: ChatCursor
  task: ImageTask
  controller: AbortController
  expiry?: NodeJS.Timeout
  finish: (phase?: 'failed' | 'review') => void
}

// A review retains an editable ticket, not a running backend or a storage write lease.
export function imageJobs(store: ChatStore, host: PluginHost, runs: Generations, t: Translator) {
  const images = store.generatedImages
  const jobs = new Map<string, Job>()
  function visible(chat: ChatCursor, job: Job) {
    return (
      job.chat.id === chat.id &&
      job.chat.worldId === chat.worldId &&
      images.visible(chat, job.task.anchorId, job.task.messageId)
    )
  }
  function remove(job: Job) {
    if (!jobs.delete(job.task.ticket)) return
    clearTimeout(job.expiry)
    runs.activity.notify('media')
    job.controller.abort()
    job.finish()
  }
  const off = store.hooks.on('chat.changed', ({ chatId, change }) => {
    if (
      !isNavigation(change) &&
      !['deleted', 'messagesRemoved', 'truncated', 'visibility', 'regenerated'].includes(change)
    )
      return
    for (const job of jobs.values())
      if (job.chat.id === chatId && (change === 'deleted' || !visible(job.chat, job))) remove(job)
  })
  host.submitImage = (plugin, action, chatId, worldId, actor, value) => {
    const chat = store.cursor(chatId, worldId)
    submit(chat, plugin, action, { revision: chat.revision, input: value, actor }, true)
    runs.imageQueued(chat)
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
      pluginRevision,
      ...options
    } = data
    const placement = messageId ? 'message' : 'chat'
    const tool = host.active(plugin)
    if (pluginRevision !== undefined && tool.revision !== pluginRevision) throw new Conflict('PLUGIN_SETTINGS_CONFLICT')
    const spec = tool.actions.find((a) => a.id === action && a.placement === placement)?.input
    if (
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
      (options.source && !spec.sources?.includes(options.source))
    )
      throw new DomainError('PLUGIN_ACTION_INVALID')
    checkOverrides(tool.settings, tool.values, spec.overrides, options.overrides)
    if (messageId) store.timeline.actionMessage(chat, messageId)
    const prior = target ? images.find(chat, target) : messageId ? images.forMessage(chat, messageId) : undefined
    if (prior && (prior.pluginId !== plugin || prior.actionId !== action || prior.messageId !== messageId))
      throw new DomainError('PLUGIN_ACTION_INVALID')
    const running = [...jobs.values()].filter((job) => job.task.phase !== 'failed' && job.task.ticket !== retryTicket)
    if (
      running.length >= 32 ||
      running.filter((job) => executing(job.task)).length >= 8 ||
      running.some(
        (job) =>
          job.chat.id === chat.id && (job.task.id === prior?.id || (messageId && job.task.messageId === messageId)),
      )
    )
      throw new Conflict('IMAGE_TASK_BUSY')

    const retry = retryTicket ? jobs.get(retryTicket) : undefined
    if (retryTicket && !retry) throw new Conflict('IMAGE_TASK_EXPIRED')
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
    if (retry && !value && retry.task.phase === 'review') throw new DomainError('PLUGIN_ACTION_INVALID')
    if (retry) remove(retry)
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
      if (old.task.phase === 'failed' && old.task.id === entry.id) remove(old)
    }
    const job: Job = {
      chat,
      task,
      controller,
      finish: runs.activity.start(
        chat,
        task.ticket,
        'image',
        () => remove(job),
        plugin,
        () => visible(chat, job),
      ),
    }
    jobs.set(task.ticket, job)
    tool.signal.addEventListener('abort', () => remove(job), { once: true, signal })
    function park(phase: 'review' | 'failed') {
      task.phase = phase
      job.finish(phase)
      job.expiry = setTimeout(() => remove(job), 30 * 60000).unref()
      const parked = [...jobs.values()].filter((j) => j.task.phase === phase)
      if (phase === 'failed' && parked.length > 12) remove(parked[0]!)
    }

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
      if (!retry && plan?.review) {
        park('review')
        return
      }
      task.phase = 'generate'
      const prompt = actionInput.parse(task.value)
      const result = await host.execute(plugin, action, chat, messageId, signal, prompt, options)
      signal.throwIfAborted()
      if (!('images' in result)) return fail(result.text)
      images.append(chat, entry, { value: prompt, options, result, ...(task.origin && { origin: task.origin }) })
      remove(job)
    }

    function fail(message: string) {
      task.error = store.catalog.redactKeys(message).slice(0, 500)
      park('failed')
    }

    void generate().catch((error) => {
      if (!signal.aborted) fail(t(error instanceof DomainError ? error : new DomainError('PLUGIN_ACTION_FAILED')))
    })
    return task
  }
  return {
    submit,
    list: (chat: ChatCursor) =>
      Array.from(jobs.values())
        .filter((j) => visible(chat, j))
        .map((j) => j.task),
    cancel(chat: ChatCursor, ticket: string) {
      const job = jobs.get(ticket)
      if (job && visible(chat, job)) remove(job)
    },
    busy: () => runs.activity.running('image'),
    close() {
      off()
      for (const job of jobs.values()) remove(job)
    },
  }
}
