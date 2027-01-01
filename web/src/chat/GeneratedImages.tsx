import {
  faChevronLeft,
  faChevronRight,
  faDownload,
  faPencil,
  faRotateRight,
  faStop,
  faTrashCan,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { GeneratedImage, ImagePreview } from '../../../shared/generated-images.ts'
import { executing as active, type ImagePage, type ImageTask } from '../../../shared/image-tasks.ts'
import type { ActionOptions, PluginValues, PluginView } from '../../../shared/plugins.ts'
import { type Chat, chatPath, type PanelProps, request } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import type { EditorIntent, Invocation } from '../plugins/Action.tsx'
import { MessageImages } from './Images.tsx'
import { MessageRow } from './Message.tsx'

const phases = { prepare: '正在读取素材…', rewrite: '正在整理提示词…', generate: '正在生成图片…' } as const

type Item = { image?: ImagePreview; task?: ImageTask }

export function useGeneratedImages(
  chat: Chat,
  plugins: PluginView[] | undefined,
  edit: (action: Invocation | null) => void,
  disabled: boolean,
  onError: PanelProps['onError'],
  background: (url: string) => void,
) {
  const t = useT()
  const confirm = useConfirm()
  const cache = useQueryClient()
  const path = chatPath(chat)
  const url = `${path}/generated-images`
  const { revision } = chat.cursor
  const first = chat.messages[0]
  const initial = () => ({
    revision: chat.navigation?.revision,
    latest: first?.parentId ? first.id : 0,
    older: [] as { from: number; before: number }[],
  })
  const [ranges, setRanges] = useState(initial)
  if (
    ranges.revision !== chat.navigation?.revision ||
    (ranges.latest > 0 && (first?.id ?? 0) < ranges.latest && !ranges.older.length)
  )
    setRanges(initial())
  const queryKey = [url, chat.mediaRevision]
  const latestUrl = `${url}?from=${ranges.latest}`
  function extend(from: number, before: number) {
    setRanges((current) => {
      const bound = current.older.at(-1)?.from ?? current.latest
      if (bound === 0 || from >= bound || before > bound) return current
      return { ...current, older: [...current.older, { from, before: bound }] }
    })
  }
  const earlier = useQueries({
    queries: ranges.older.map(({ from, before }) => ({
      queryKey: [...queryKey, from, before],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        request<ImagePage>(`${url}?from=${from}&before=${before}`, 'GET', undefined, signal),
      staleTime: Infinity,
      gcTime: 0,
    })),
    combine: (pages) => ({
      images: pages.flatMap((p) => p.data?.images ?? []),
      error: pages.find((p) => p.error)?.error,
    }),
  })
  const feed = useQuery<ImagePage>({
    queryKey,
    queryFn: async ({ signal }) => {
      const prev = cache.getQueryState<ImagePage>(queryKey)
      const watch = prev?.isInvalidated ? undefined : prev?.data?.tasks.filter(active)
      if (!watch?.length || !prev?.data) return request<ImagePage>(latestUrl, 'GET', undefined, signal)
      const tickets = watch.map((job) => job.ticket).join(',')
      const update = await request<{ tasks: ImageTask[]; images?: ImagePreview[] }>(
        `${latestUrl}&watch=${tickets}`,
        'GET',
        undefined,
        signal,
      )
      return { tasks: update.tasks, images: update.images ?? prev.data.images }
    },
    refetchInterval: ({ state }) => (state.data?.tasks.some(active) ? 1000 : false),
    gcTime: 0,
  })
  const data = useMemo(
    () => (feed.data ? { tasks: feed.data.tasks, images: [...feed.data.images, ...earlier.images] } : undefined),
    [feed.data, earlier.images],
  )
  const detail = useRef<AbortController | null>(null)
  useEffect(() => () => detail.current?.abort(), [url, revision])
  async function open(invocation: Invocation, item: Item, repeat = false) {
    if (disabled) return
    detail.current?.abort()
    const controller = new AbortController()
    detail.current = controller
    try {
      const current = item.image
      const image = current
        ? await request<GeneratedImage>(`${url}/${current.id}`, 'GET', undefined, controller.signal)
        : undefined
      if (controller.signal.aborted) return
      const action = { ...invocation, image, task: item.task }
      if (repeat && current && image) {
        const round = image.rounds[image.index]!
        if (
          image.index !== current.index ||
          image.rounds.length !== current.count ||
          round.result.images[0] !== current.images[0]
        ) {
          await refresh()
          throw new Error(t('图片已变化，请重新选择。'))
        }
        if (!round.options.avatars) return await start(action, round.value, round.options, { repeat: true })
      }
      edit(action)
    } catch (error) {
      if (!controller.signal.aborted) onError(error)
    }
  }
  const waiting = useRef(new Map<string, string | undefined>())
  useEffect(() => {
    if (!data) return
    for (const [id, previous] of waiting.current) {
      if (data.tasks.some((task) => task.id === id)) continue
      const image = data.images.find((i) => i.id === id)
      if (image?.background && image.images[0] && image.images[0] !== previous) background(image.images[0])
    }
    waiting.current = new Map(
      data.tasks.filter(active).map((task) => {
        const prior = data.images.find((i) => i.id === task.id)
        return [task.id, prior?.images[0]]
      }),
    )
  }, [data, background])
  const swipe = useRef<{ id: string; x: number; y: number } | null>(null)
  const submitting = useRef(false)
  const refresh = () => cache.invalidateQueries({ queryKey: [url] })
  async function change(endpoint: string, method: string, body?: unknown) {
    try {
      await request(endpoint, method, body)
      await refresh()
    } catch (error) {
      onError(error)
    }
  }
  async function start(
    action: Invocation,
    input: string | undefined,
    options: ActionOptions,
    intent?: EditorIntent | { parameters?: PluginValues },
    trigger?: { accepted: () => void; requestText?: string },
  ) {
    if (disabled || submitting.current) return
    submitting.current = true
    try {
      const job = await request<ImageTask>(
        `${path}/plugin-actions/${action.plugin.id}/${action.action.id}/images`,
        'POST',
        {
          id: action.image?.id,
          retryTicket: action.task?.ticket,
          revision: action.revision,
          pluginRevision: action.plugin.revision,
          messageId: action.messageId,
          input,
          ...options,
          ...intent,
          requestText: trigger?.requestText,
          command: trigger && !trigger.requestText ? true : undefined,
        },
      )
      if (active(job)) waiting.current.set(job.id, action.image?.rounds[action.image.index]?.result.images[0])
      trigger?.accepted()
      edit(null)
      await cache.cancelQueries({ queryKey })
      cache.setQueryData<ImagePage>(queryKey, (old) => ({
        images: old?.images ?? [],
        tasks: [...(old?.tasks ?? []).filter((item) => item.id !== job.id), job],
      }))
      await refresh()
    } catch (error) {
      onError(error)
    } finally {
      submitting.current = false
    }
  }

  // The job and its persisted image share the same ID. Keep the last successful image visible while it is being redrawn.
  const items = new Map<string, Item>()
  for (const image of data?.images ?? []) items.set(image.id, { image })
  for (const task of data?.tasks ?? []) items.set(task.id, { ...items.get(task.id), task })
  const groups = new Map<number | null, Item[]>()
  for (const item of items.values()) {
    const entry = item.image ?? item.task!
    const list = groups.get(entry.anchorId) ?? []
    list.push(item)
    groups.set(entry.anchorId, list)
  }

  for (const group of groups.values())
    group.sort((a, b) => (a.image ?? a.task!).createdAt - (b.image ?? b.task!).createdAt)

  function render(anchor: number | null, inline = false) {
    return groups.get(anchor)?.map(({ image, task }) => {
      const entry = image ?? task!
      if (!!entry.messageId !== inline) return null
      const { id, pluginId, actionId, messageId } = entry
      const plugin = plugins?.find((p) => p.active && p.id === pluginId)
      const action = plugin?.actions.find((a) => a.id === actionId && a.input?.images)
      const invocation = plugin && action ? { plugin, action, revision, messageId, task } : undefined
      const actor = task?.options.actor ?? image?.actor
      const member = chat.members.find((m) => m.id === actor)
      const pending = task && active(task)
      const redraw = () => {
        if (invocation && image && !task) void open(invocation, { image }, true)
      }
      const cancel = () => task && void change(`${url}/tasks/${task.ticket}`, 'DELETE')
      const select = (index: number) => void change(`${url}/${id}`, 'PUT', { index })
      const remove = async () => {
        if (
          await confirm({
            title: t('删除这组图片？'),
            message: t('将从聊天中移除这组图片及其重画记录。'),
            danger: true,
          })
        )
          await change(`${url}/${id}`, 'DELETE')
      }
      const content = (
        <div className="image-task" key={id}>
          <div
            className="image-stage"
            onTouchStart={(event) => {
              const point = event.touches[0]
              swipe.current = point && event.touches.length === 1 ? { id, x: point.clientX, y: point.clientY } : null
            }}
            onTouchEnd={(event) => {
              const start = swipe.current
              swipe.current = null
              const point = event.changedTouches[0]
              if (!image || pending || !point || start?.id !== id) return
              const dx = point.clientX - start.x
              if (Math.abs(dx) < 42 || Math.abs(dx) < 1.5 * Math.abs(point.clientY - start.y)) return
              const next = image.index + (dx < 0 ? 1 : -1)
              if (next >= 0 && next < image.count) select(next)
              else if (action?.input?.swipeGenerate && !task) {
                if (next < 0 && image.count > 1) select(image.count - 1)
                if (next === image.count) redraw()
              }
            }}
          >
            <MessageImages images={image?.images} />
            {task && task.phase !== 'failed' && task.phase !== 'review' && (
              <div className="image-placeholder" role="status">
                <svg
                  className="image-landscape"
                  aria-hidden="true"
                  width="62"
                  height="40"
                  viewBox="0 0 62 40"
                  fill="none"
                >
                  <circle cx="42" cy="11" r="6" fill="var(--quote)" />
                  <path
                    d="M2 34 21 10 40 34M31 23 36 17 43 25 48 21 60 34H2"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinejoin="round"
                  />
                </svg>
                {t(phases[task.phase])}
                <IconButton label={t('停止等待')} icon={faStop} size={12} onClick={cancel} />
              </div>
            )}
          </div>
          {task?.phase === 'review' && invocation && (
            <button
              className="image-review"
              type="button"
              disabled={disabled}
              onClick={() => void open(invocation, { image, task })}
            >
              <strong>{t('确认提示词')}</strong>
              <span>{task.value}</span>
            </button>
          )}
          {task?.error && <small role="alert">{task.error}</small>}
          {!pending && (
            <div className="image-controls">
              {image && image.count > 1 && (
                <>
                  <IconButton
                    icon={faChevronLeft}
                    label={t('上一轮')}
                    disabled={!image.index}
                    onClick={() => select(image.index - 1)}
                  />
                  <small>
                    {image.index + 1} / {image.count}
                  </small>
                  <IconButton
                    icon={faChevronRight}
                    label={t('下一轮')}
                    disabled={image.index + 1 === image.count}
                    onClick={() => select(image.index + 1)}
                  />
                </>
              )}
              {invocation && (
                <>
                  <IconButton
                    icon={faPencil}
                    label={t('编辑提示词')}
                    disabled={disabled}
                    onClick={() => void open(invocation, { image, task })}
                  />
                  {image && !task && !image.avatars && (
                    <IconButton icon={faRotateRight} label={t('再来一张')} disabled={disabled} onClick={redraw} />
                  )}
                </>
              )}
              {image?.images.map((src, i) => (
                <a key={src} href={src} download title={t('下载图片')} aria-label={`${t('下载图片')} ${i + 1}`}>
                  <Icon icon={faDownload} size={14} />
                </a>
              ))}
              {task ? (
                <IconButton icon={faXmark} label={t('关闭')} onClick={cancel} />
              ) : (
                <IconButton icon={faTrashCan} label={t('删除这组图片')} onClick={() => void remove()} />
              )}
            </div>
          )}
        </div>
      )
      return inline ? (
        content
      ) : (
        <MessageRow
          key={id}
          name={member?.data.name ?? t('图片')}
          image={member?.data.avatar}
          createdAt={entry.createdAt}
          content=""
        >
          {content}
        </MessageRow>
      )
    })
  }
  return {
    start,
    render,
    data,
    open,
    extend,
    error: feed.error ?? earlier.error,
    busy: (id: number) => groups.get(id)?.some((item) => item.task?.messageId === id && item.task.phase !== 'failed'),
    forMessage: (id: number) => groups.get(id)?.find((item) => (item.image ?? item.task)?.messageId === id),
  }
}
