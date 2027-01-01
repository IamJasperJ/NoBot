import {
  faCommentDots,
  faComments,
  faCubes,
  faFileLines,
  faImage,
  faImages,
  faMasksTheater,
  faPanorama,
  faPencil,
  faPerson,
  faPortrait,
  faUser,
} from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type { TriggerResult } from '../../../shared/image-input.ts'
import type { ActionOptions, InputSource, PluginActionResult, PluginView } from '../../../shared/plugins.ts'
import { visibleSetting } from '../../../shared/plugins.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import { type Chat, chatPath, type PanelProps, request, useData } from '../api.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { line as glyph } from '../icons.ts'
import type { ActionPanel, EditorIntent, Invocation } from '../plugins/Action.tsx'
import { type Action, ActionList } from './ActionList.tsx'
import type { DraftBuffer } from './drafts.ts'
import { useGeneratedImages } from './GeneratedImages.tsx'
import type { useImageUpload } from './Images.tsx'

const imageModes = [
  ['raw', '最后消息原文', faFileLines],
  ['character', '角色全身', faPerson],
  ['portrait', '角色特写', faPortrait],
  ['persona', '我的形象', faUser],
  ['scene', '当前场景', faMasksTheater],
  ['last', '最后一条消息', faCommentDots],
  ['background', '地点与背景', faPanorama],
  ['recent', '近期对话', faComments],
] as const

type Props = Pick<PanelProps, 'notify' | 'onError'> & {
  chat: Chat
  buffer: DraftBuffer
  background: (url: string) => void
  refreshChat: () => Promise<void>
  actors: Chat['members']
  disabled: boolean
  upload: ReturnType<typeof useImageUpload>
  setModal: (panel: ActionPanel | null) => void
}

export function useChatPlugins({
  chat,
  actors,
  disabled,
  upload,
  notify,
  onError,
  setModal,
  buffer,
  background,
  refreshChat,
}: Props) {
  const t = useT()
  const path = chatPath(chat)
  const { revision } = chat.cursor
  const group = actors.length > 1
  const cache = useQueryClient()
  const last = chat.messages.findLast(
    (m) => !m.excluded && m.kind !== 'comment' && actors.some((a) => a.id === m.speakerId),
  )
  const plugins = useData<PluginView[]>('/plugins', 30_000)
  const [recognizing, recognize] = useState(false)
  const pluginRequest = useRef<AbortController | null>(null)
  const pictures = useGeneratedImages(chat, plugins.data, setModal, disabled, onError, background)
  useEffect(() => () => pluginRequest.current?.abort(), [])
  function close() {
    recognize(false)
    pluginRequest.current?.abort()
    pluginRequest.current = null
    setModal(null)
  }
  function cancel(action: ActionPanel) {
    pluginRequest.current?.abort()
    pluginRequest.current = null
    setModal({ ...action, pending: false })
  }
  async function invoke(action: Invocation, input?: string, options?: ActionOptions, intent?: EditorIntent) {
    if (pluginRequest.current || disabled) return
    if (action.action.input?.images) return pictures.start(action, input, options ?? {}, intent)
    const controller = new AbortController()
    pluginRequest.current = controller
    setModal({ ...action, pending: true, result: undefined, error: undefined })
    try {
      const result = await request<PluginActionResult>(
        `${path}/plugin-actions/${action.plugin.id}/${action.action.id}`,
        'POST',
        { revision: action.revision, messageId: action.messageId, input, ...options },
        controller.signal,
      )
      if (!controller.signal.aborted) setModal({ ...action, pending: false, result, error: undefined })
    } catch (error) {
      if (controller.signal.aborted) return
      if (action.action.input) {
        const message = error instanceof Error && error.message ? error.message : t('插件动作执行失败。')
        setModal({ ...action, pending: false, error: message })
      } else {
        close()
        onError(error)
      }
    } finally {
      if (pluginRequest.current === controller) pluginRequest.current = null
    }
  }

  function pluginActions(message?: VisibleMessage, catalog = plugins.error ? undefined : plugins.data) {
    if (!catalog) return []
    const placement = message ? 'message' : 'chat'
    const items = []
    for (const plugin of catalog) {
      if (!plugin.active) continue
      for (const action of plugin.actions) {
        if (action.placement !== placement) continue
        const key = `${plugin.id}/${action.id}`
        const label = `${action.label} · ${plugin.name}`
        items.push({
          key,
          plugin,
          action,
          label,
          icon: action.input?.images ? faImage : faCubes,
          image: action.input?.images ? action.input : undefined,
          showLabel: !action.input?.images,
          disabled: disabled || !!(action.input?.images && message && pictures.busy(message.id)),
          command: action.input ? action.command : undefined,
          run: (initial?: string, source?: InputSource, actor?: string) => {
            const invocation: Invocation = { plugin, action, revision, messageId: message?.id }
            if (!action.input) return void invoke(invocation)
            invocation.initial = initial ?? message?.displayContent ?? message?.content
            invocation.speaker = message?.speakerId ?? undefined
            if (action.input.images) {
              const existing = message && pictures.forMessage(message.id)
              if (existing) {
                if (existing.task && existing.task.phase !== 'failed') return
                return setModal({ ...invocation, ...existing })
              }
              if (message && action.input.messageSource && invocation.initial?.trim()) {
                const who = actors.find((a) => a.id === message.speakerId) ?? actors[0]
                return void invoke(invocation, undefined, { source: action.input.messageSource, actor: who?.id })
              }
              if (source || (message && invocation.initial?.trim())) {
                const speaker = actor ?? message?.speakerId ?? last?.speakerId
                const who = actors.find((a) => a.id === speaker) ?? actors[0]
                return void invoke(invocation, invocation.initial, {
                  source,
                  actor: action.input.sources || action.input.avatars ? who?.id : undefined,
                })
              }
            }
            setModal(invocation)
          },
        })
      }
    }
    return items
  }
  const tools = pluginActions()
  const drawings = tools.filter((item) => item.image)
  function imageActions() {
    const items: Action[] = [upload.uploadAction]
    for (const tool of drawings) {
      items.push({
        key: tool.key,
        label: t('自定义提示词'),
        heading: drawings.length > 1 ? tool.label : undefined,
        icon: faPencil,
        disabled,
        run: () => tool.run(),
      })
      if (tool.image?.gallery && actors.length)
        items.push({
          key: `${tool.key}/gallery`,
          label: t('角色图库'),
          icon: faImages,
          disabled,
          run: () =>
            setModal({
              plugin: tool.plugin,
              action: tool.action,
              revision,
              gallery: true,
              speaker: last?.speakerId ?? undefined,
            }),
        })
      let heading = tool.image?.rewrite ? t('AI 整理后直接生成') : t('直接生成')
      for (const [source, label, icon] of imageModes) {
        if (!tool.image?.sources?.includes(source)) continue
        const cast = group && (source === 'character' || source === 'portrait') ? actors : [undefined]
        for (const actor of cast) {
          items.push({
            key: `${tool.key}/${source}/${actor?.id ?? ''}`,
            label: actor ? `${t(label)} · ${actor.data.name}` : t(label),
            heading: source === 'raw' ? undefined : heading || undefined,
            icon,
            disabled,
            run: () => tool.run(undefined, source, actor?.id),
          })
          if (source !== 'raw') heading = ''
        }
      }
    }
    return items
  }
  async function route(input: string, unmatched: (name?: string) => void) {
    if (disabled) return
    if (pluginRequest.current) return notify(t('插件还在处理输入，请稍后再发送。'), 'warning')
    const draft = buffer.current()
    const controller = new AbortController()
    pluginRequest.current = controller
    const release = () => {
      if (pluginRequest.current === controller) {
        pluginRequest.current = null
        recognize(false)
      }
    }
    const off = buffer.subscribe(() => {
      if (draft !== buffer.current()) {
        controller.abort()
        release()
      }
    })
    try {
      const catalog = cache.getQueryState(['/plugins'])
      let available = tools
      if (!plugins.data || plugins.error || catalog?.isInvalidated || catalog?.fetchStatus === 'fetching') {
        recognize(true)
        const refresh = await plugins.refetch({ cancelRefetch: false, throwOnError: true })
        if (controller.signal.aborted || draft !== buffer.current()) return
        if (!refresh.data) throw new Error(t('无法加载插件。'))
        available = pluginActions(undefined, refresh.data)
      }
      const parsed = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(input.trim())
      const name = parsed?.[1]
      const command = name?.toLowerCase()
      const text = parsed ? (parsed[2] ?? '') : input
      const candidates = available.filter(({ command: shortcut, image, plugin }) =>
        command
          ? shortcut === name || image?.commands?.includes(command)
          : image?.intercept && visibleSetting({ when: image.intercept }, plugin.values, plugin.settings),
      )
      if (command && candidates.length > 1) return notify(t('多个插件注册了同名命令，请从会话菜单选择。'), 'warning')
      const first = candidates[0]
      if (command && first && !first.image?.commands?.includes(command)) {
        release()
        return first.run(text)
      }
      if (candidates.length) recognize(true)
      for (const tool of candidates) {
        const { plugin, action } = tool
        const result = await request<TriggerResult>(
          `${path}/plugin-actions/${plugin.id}/${action.id}/trigger`,
          'POST',
          { revision, trigger: { text, command } },
          controller.signal,
        )
        if (controller.signal.aborted || draft !== buffer.current()) return
        if (
          cache.getQueryData<PluginView[]>(['/plugins'])?.find((p) => p.id === plugin.id)?.revision !== plugin.revision
        )
          throw new Error(t('插件已更改，请重新发送。'))
        switch (result.kind) {
          case 'skip':
            continue
          case 'message':
            return notify(t(result.text), result.error ? 'warning' : 'success')
          case 'edit':
            release()
            buffer.clear(draft)
            return tool.run()
          case 'settings': {
            const saved = await request<PluginView>(`/plugins/${plugin.id}`, 'PUT', {
              revision: plugin.revision,
              enabled: true,
              values: { ...plugin.values, ...result.patch },
            })
            await cache.invalidateQueries({ queryKey: ['/plugins'] })
            if (saved.error) return notify(saved.error, 'warning')
            buffer.clear(draft)
            return notify(t('插件设置已保存'))
          }
          case 'generate': {
            const actor = actors.find((a) => a.id === last?.speakerId) ?? actors[0]
            return await pictures.start(
              { plugin, action, revision },
              result.input,
              {
                actor: action.input?.sources || action.input?.avatars ? actor?.id : undefined,
                source: result.source,
                overrides: result.overrides,
              },
              { parameters: result.parameters },
              {
                accepted: () => {
                  buffer.clear(draft)
                  if (!command) void refreshChat().catch(onError)
                },
                requestText: command ? undefined : text,
              },
            )
          }
        }
      }
      release()
      unmatched(name)
    } catch (error) {
      if (!controller.signal.aborted) onError(error)
    } finally {
      off()
      release()
    }
  }

  const attachments = (
    <>
      {drawings.length ? (
        <ActionList label={t('添加图片')} icon={glyph.photo} size={19} actions={imageActions} />
      ) : (
        <IconButton
          label={t('添加图片')}
          icon={glyph.photo}
          size={19}
          disabled={plugins.isPending || upload.uploadAction.disabled}
          onClick={upload.uploadAction.run}
        />
      )}
      {upload.picker}
    </>
  )
  const menu = [
    !!plugins.error && {
      label: t('重新加载插件操作'),
      heading: t('无法加载插件。'),
      icon: faCubes,
      disabled: plugins.isFetching,
      run: () => void plugins.refetch(),
    },

    ...tools.filter((item) => !item.image),
  ]
  return { pictures, route, recognizing, close, cancel, invoke, actions: pluginActions, menu, attachments }
}
