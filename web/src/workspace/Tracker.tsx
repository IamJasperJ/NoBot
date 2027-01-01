import { faAngleRight, faChartSimple } from '@fortawesome/free-solid-svg-icons'
import { useQuery } from '@tanstack/react-query'
import { Fragment, type ReactNode, useState } from 'react'
import { z } from 'zod'
import type { Activity } from '../../../shared/activity.ts'
import { variableName } from '../../../shared/variables.ts'
import type { VariableView } from '../../../src/variables/schema.ts'
import { type Chat, chatPath, contentRevision, type PanelProps, request, useData } from '../api.ts'
import { useStorySummary } from '../chat/summary.ts'
import { replyUsage, usageRows } from '../chat/usage.ts'
import { type Glyph, Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { line } from '../icons.ts'
import { useDeviceOptions } from './device.ts'
import { Face } from './face.tsx'

type GroupProps = {
  title: string
  icon: Glyph
  count?: number
  action?: { label: string; run: () => void }
  children: ReactNode
  disclosure?: [boolean, (expanded: boolean) => void]
}
function TrackerGroup({ title, icon, count, action, children, disclosure }: GroupProps) {
  const local = useState(true)
  const [expanded, toggle] = disclosure ?? local
  return (
    <section className="tracker-group">
      <header>
        <h3>
          <button
            type="button"
            className="tracker-title"
            aria-expanded={expanded}
            aria-label={title}
            onClick={() => toggle(!expanded)}
          >
            <Icon icon={icon} size={16} />
            <span>{title}</span>
            {count !== undefined && <small>{count}</small>}
            <Icon className="toggle-indicator" icon={faAngleRight} size={10} />
          </button>
        </h3>
        {action && (
          <button className="track-edit" type="button" onClick={action.run}>
            {action.label}
          </button>
        )}
      </header>
      {expanded && <div className="tracker-content">{children}</div>}
    </section>
  )
}

const watchOptions = z.object({ pins: z.array(variableName).default([]) })
function Watch({ chat, refresh }: Pick<PanelProps, 'refresh'> & { chat: Chat }) {
  const t = useT()
  const {
    value: { pins },
    error,
    save,
  } = useDeviceOptions(`nobot.watch.${chat.cursor.worldId}.${chat.cursor.id}`, watchOptions)
  const pinnedNames = new Set(pins)
  const [all, showAll] = useState(false)
  const path = `${chatPath(chat)}/variables`
  const revision = contentRevision(chat)
  const query = useQuery({
    queryKey: [path, 'watch', revision],
    staleTime: Infinity,
    gcTime: 60_000,
    queryFn: async ({ signal }) => {
      const view = await request<VariableView & { revision: number }>(path, 'GET', undefined, signal)
      // The watch pane stores only this branch's shared values. The full editor owns all other scopes.
      return { revision: view.revision, entries: view.entries.filter((item) => item.characterId === null) }
    },
  })
  const data = query.data
  const stale = data && (data.revision < revision || data.revision > chat.cursor.revision)
  const rows = stale
    ? []
    : (data?.entries.toSorted((a, b) => Number(pinnedNames.has(b.name)) - Number(pinnedNames.has(a.name))) ?? [])
  return (
    <>
      {error && <small role="alert">{t('无法读写此设备的阅读设置。')}</small>}
      {query.error ? (
        <button type="button" onClick={() => void query.refetch()}>
          {query.error.message || t('重新加载')}
        </button>
      ) : stale ? (
        <button type="button" onClick={() => void refresh(['chat', 'variables'])}>
          {t('刷新会话')}
        </button>
      ) : !data ? (
        <small>{t('加载中…')}</small>
      ) : !rows.length ? (
        <small className="track-empty">{t('暂无共享变量')}</small>
      ) : (
        <dl className="watch-list">
          {(all ? rows : rows.slice(0, 12)).map(({ name, value }) => {
            const pinned = pinnedNames.has(name)
            return (
              <div className="watch-entry" key={name}>
                <dt>
                  <IconButton
                    label={`${t(pinned ? '取消置顶变量' : '置顶变量')} · ${name}`}
                    icon={line.pin}
                    size={14}
                    aria-pressed={pinned}
                    onClick={() => save({ pins: pinned ? pins.filter((n) => n !== name) : [...pins, name] })}
                  />
                  <span>{name}</span>
                </dt>
                <dd>
                  {value.length > 54 ? (
                    <details>
                      <summary>{value.slice(0, 35)}…</summary>
                      <p>{value}</p>
                    </details>
                  ) : (
                    value || '—'
                  )}
                </dd>
              </div>
            )
          })}
        </dl>
      )}
      {rows.length > 12 && (
        <button type="button" className="track-edit" onClick={() => showAll(!all)}>
          {t(all ? '收起' : '显示全部')}
        </button>
      )}
    </>
  )
}

function StoryNote({ chat }: { chat: Chat }) {
  const t = useT()
  const disclosure = useState(false)
  const { data, error, isPending } = useStorySummary(chat, chat.cursor.revision, disclosure[0])
  return (
    <TrackerGroup
      title={t(data?.needsReview ? '待复核的摘要' : '已采纳的摘要')}
      icon={line.book}
      disclosure={disclosure}
    >
      {error ? (
        <p role="alert">{error.message}</p>
      ) : isPending ? (
        <small>{t('加载中…')}</small>
      ) : (
        <>
          {data?.needsReview && (
            <p role="status">{t('聊天内容已变更，旧摘要已暂停发送给模型。请在会话菜单的「剧情摘要」中复核。')}</p>
          )}
          <p>{data?.text ?? t('暂无摘要。可在会话菜单中生成或填写。')}</p>
        </>
      )}
    </TrackerGroup>
  )
}

const activityNames = { image: '图片任务', reply: '生成对话', draft: '插件草稿', action: '插件动作' } as const
function ActivityList({ world, onError, select, chat }: PanelProps) {
  const t = useT()
  const tasks = useData<Activity[]>('/activity', 30000)
  const entries = tasks.data?.filter((a) => a.worldId === world.world.id) ?? []
  if (!entries.length && !tasks.error) return null
  async function cancel(id: string) {
    try {
      await request(`/activity/${id}`, 'DELETE')
      await tasks.refetch()
    } catch (e) {
      onError(e)
    }
  }
  return (
    <TrackerGroup title={t('运行中任务')} icon={line.clock} count={entries.length}>
      {tasks.error && <small role="alert">{tasks.error.message}</small>}
      {entries.map((item) => (
        <div key={item.id} className="spread">
          <div>
            <strong>{t(activityNames[item.kind])}</strong>
            <small>
              {' '}
              {item.plugin} · {t(item.phase === 'review' ? '待确认' : item.phase === 'failed' ? '已失败' : '运行中')}
            </small>
            {item.chatId !== chat?.cursor.id && (
              <button type="button" onClick={() => void select(item.worldId, item.chatId).catch(onError)}>
                {t('打开会话')} #{item.chatId}
              </button>
            )}
          </div>
          <button className="track-edit" type="button" onClick={() => void cancel(item.id)}>
            {t(item.phase === 'running' ? '停止任务' : '撤销任务')}
          </button>
        </div>
      ))}
    </TrackerGroup>
  )
}
export function Tracker(props: PanelProps) {
  const { chat, world, app, open, refresh } = props
  const t = useT()
  const members = chat?.members.filter((m) => m.controller) ?? []
  const time = world.world.worldTime
  const where = chat?.location
  const scene = chat?.options.scene
  const info = chat?.messages.findLast((m) => !m.excluded && m.info)?.info
  const usage = info && usageRows(replyUsage(info))
  return (
    <section className="tracker" aria-label={t('信息追踪')}>
      <ActivityList {...props} />
      {!chat && (
        <section className="world-context">
          <h3>{world.world.name}</h3>
          {world.world.description && <p>{world.world.description}</p>}
          <dl>
            <dt>{t('会话')}</dt>
            <dd>{app.worlds.find((w) => w.id === world.world.id)?.chats ?? 0}</dd>
            <dt>{t('可用角色')}</dt>
            <dd>{world.cast.length}</dd>
          </dl>
        </section>
      )}
      {(where || scene || time) && (
        <TrackerGroup
          title={t('当前场景')}
          icon={line.place}
          action={world.atlas ? { label: t('查看地图'), run: () => open('atlas') } : undefined}
        >
          {where && <strong className="place-name">{where.name}</strong>}
          {time && (
            <div className="story-clock" title={t('世界时间')}>
              <Icon icon={line.clock} size={14} />
              {time}
            </div>
          )}
          {where?.description && <p>{where.description}</p>}
          {scene && <p>{scene}</p>}
        </TrackerGroup>
      )}
      {chat && (
        <TrackerGroup
          title={t('会话成员')}
          icon={line.people}
          count={members.length}
          action={{ label: t('会话设置'), run: () => open('chats') }}
        >
          {members.map((m) => (
            <div className="track-member" key={m.id}>
              <Face name={m.data.name} image={m.data.avatar} />
              <span>{m.data.name}</span>
              <small>{t(m.controller === 'human' ? '我' : m.muted ? '已静音' : '角色')}</small>
            </div>
          ))}
          {!members.length && <small>{t('普通对话')}</small>}
        </TrackerGroup>
      )}
      {chat && (
        <TrackerGroup
          title={t('共享变量')}
          icon={line.variables}
          action={{ label: t('管理变量'), run: () => open('variables') }}
        >
          <Watch key={chat.cursor.id} chat={chat} refresh={refresh} />
        </TrackerGroup>
      )}
      {chat?.cursor.leaf != null && <StoryNote key={chat.cursor.id} chat={chat} />}
      {usage && (usage.input.length > 0 || usage.output.length > 0) && (
        <TrackerGroup title={t('最近回复')} icon={faChartSimple}>
          <dl>
            {[...usage.input, ...usage.output].map(([label, value]) => (
              <Fragment key={label}>
                <dt>{t(label)}</dt>
                <dd>{value.toLocaleString()}</dd>
              </Fragment>
            ))}
          </dl>
        </TrackerGroup>
      )}
    </section>
  )
}
