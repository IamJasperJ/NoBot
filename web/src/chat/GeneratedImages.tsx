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
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import type { GeneratedImage } from '../../../shared/generated-images.ts'
import type { ImageFeed, ImageTask } from '../../../shared/image-tasks.ts'
import type { ActionOptions, PluginValues, PluginView } from '../../../shared/plugins.ts'
import { type Chat, chatPath, contentRevision, type PanelProps, request } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import type { Invocation } from '../plugins/Action.tsx'
import { MessageImages } from './Images.tsx'
import { MessageRow } from './Message.tsx'

const phases = { prepare: '正在读取素材…', rewrite: '正在整理提示词…', generate: '正在生成图片…' } as const

const active = (task: ImageTask) => task.phase !== 'failed' && task.phase !== 'review'

type Item = { image?: GeneratedImage; task?: ImageTask }

export function useGeneratedImages(
  chat: Chat,
  plugins: PluginView[] | undefined,
  edit: (action: Invocation | null) => void,
  disabled: boolean,
  onError: PanelProps['onError'],
  background: (url: string) => void,
  running: boolean,
) {
  const t = useT()
  const confirm = useConfirm()
  const cache = useQueryClient()
  const path = chatPath(chat)
  const url = `${path}/generated-images`
  const { revision } = chat.cursor
  const queryKey = [url, contentRevision(chat)]
  const feed = useQuery<ImageFeed>({
    queryKey,
    queryFn: async ({ signal }) => {
      const prev = cache.getQueryState<ImageFeed>(queryKey)
      const watch = prev?.isInvalidated ? undefined : prev?.data?.tasks.filter(active)
      if (!watch?.length || !prev?.data) return request<ImageFeed>(url, 'GET', undefined, signal)
      const tickets = watch.map((job) => job.ticket).join(',')
      const update = await request<{ tasks: ImageTask[]; images?: GeneratedImage[] }>(
        `${url}?watch=${tickets}`,
        'GET',
        undefined,
        signal,
      )
      return { tasks: update.tasks, images: update.images ?? prev.data.images }
    },
    refetchInterval: ({ state }) =>
      state.data?.tasks.some(active) || (running && plugins?.some((p) => p.active && p.imageTool)) ? 1000 : false,
    gcTime: 0,
  })
  const waiting = useRef(new Map<string, string | undefined>())
  useEffect(() => {
    const data = feed.data
    if (!data) return
    for (const [id, previous] of waiting.current) {
      if (data.tasks.some((task) => task.id === id)) continue
      const image = data.images.find((i) => i.id === id)
      const round = image?.rounds[image.index]
      if (round?.result.background && round.result.images[0] && round.result.images[0] !== previous)
        background(round.result.images[0])
    }
    waiting.current = new Map(
      data.tasks.filter(active).map((task) => {
        const prior = data.images.find((i) => i.id === task.id)
        return [task.id, prior?.rounds[prior.index]?.result.images[0]]
      }),
    )
  }, [feed.data, background])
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
    intent?: { parameters?: PluginValues; edited?: boolean; repeat?: boolean },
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
      cache.setQueryData<ImageFeed>(queryKey, (old) => ({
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
  for (const image of feed.data?.images ?? []) items.set(image.id, { image })
  for (const task of feed.data?.tasks ?? []) items.set(task.id, { ...items.get(task.id), task })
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
      const invocation = plugin && action ? { plugin, action, revision, messageId, image, task } : undefined
      const round = image?.rounds[image.index]
      const actor = task?.options.actor ?? round?.options.actor
      const member = chat.members.find((m) => m.id === actor)
      const pending = task && active(task)
      const redraw = () => {
        if (!invocation || !round || disabled || task) return
        if (round.options.avatars) return edit(invocation)
        void start(invocation, round.value, round.options, { repeat: true })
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
              if (image.rounds[next]) select(next)
              else if (action?.input?.swipeGenerate && !task) {
                if (next < 0 && image.rounds.length > 1) select(image.rounds.length - 1)
                if (next === image.rounds.length) redraw()
              }
            }}
          >
            <MessageImages images={round?.result.images} />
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
            <button className="image-review" type="button" disabled={disabled} onClick={() => edit(invocation)}>
              <strong>{t('确认提示词')}</strong>
              <span>{task.value}</span>
            </button>
          )}
          {task?.error && <small role="alert">{task.error}</small>}
          {!pending && (
            <div className="image-controls">
              {image && image.rounds.length > 1 && (
                <>
                  <IconButton
                    icon={faChevronLeft}
                    label={t('上一轮')}
                    disabled={!image.index}
                    onClick={() => select(image.index - 1)}
                  />
                  <small>
                    {image.index + 1} / {image.rounds.length}
                  </small>
                  <IconButton
                    icon={faChevronRight}
                    label={t('下一轮')}
                    disabled={image.index + 1 === image.rounds.length}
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
                    onClick={() => edit(invocation)}
                  />
                  {round && !task && !round.options.avatars && (
                    <IconButton icon={faRotateRight} label={t('再来一张')} disabled={disabled} onClick={redraw} />
                  )}
                </>
              )}
              {round?.result.images.map((src, i) => (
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
    data: feed.data,
    error: feed.error,
    busy: (id: number) => groups.get(id)?.some((item) => item.task?.messageId === id && item.task.phase !== 'failed'),
    forMessage: (id: number) => groups.get(id)?.find((item) => (item.image ?? item.task)?.messageId === id),
  }
}
