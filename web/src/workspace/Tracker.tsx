import { faAngleRight, faThumbtack } from '@fortawesome/free-solid-svg-icons'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { variableName } from '../../../shared/variables.ts'
import type { PlayStore } from '../../../src/play/store.ts'
import type { VariableView } from '../../../src/variables/schema.ts'
import { type Chat, chatPath, contentRevision, type PanelProps, request, useData } from '../api.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { useDeviceOptions } from './device.ts'
import { Face } from './face.tsx'

const watchOptions = z.object({ pins: z.array(variableName).default([]) })
function Watch({ chat, open, refresh }: Pick<PanelProps, 'open' | 'refresh'> & { chat: Chat }) {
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
    <section>
      <header>
        <h3>
          {t('共享变量')}
          {!!rows.length && <small>{rows.length}</small>}
        </h3>
        <button type="button" className="track-edit" onClick={() => open('variables')}>
          {t('管理变量')}
          <Icon icon={faAngleRight} size={11} />
        </button>
      </header>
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
                    icon={faThumbtack}
                    size={11}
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
    </section>
  )
}

function StoryNote({ chat }: { chat: Chat }) {
  const [expanded, toggle] = useState(false)
  const t = useT()
  const query = useData<ReturnType<PlayStore['summary']>>(
    expanded ? `${chatPath(chat)}/summary?revision=${chat.cursor.revision}` : null,
  )
  return (
    <section>
      <details onToggle={(event) => toggle(event.currentTarget.open)}>
        <summary>{t('已采纳的摘要')}</summary>
        {query.error ? (
          <p role="alert">{query.error.message}</p>
        ) : query.isPending ? (
          <small>{t('加载中…')}</small>
        ) : query.data ? (
          <p>{query.data.text}</p>
        ) : (
          <p>{t('暂无摘要。可在会话菜单中生成或填写。')}</p>
        )}
      </details>
    </section>
  )
}

export function Tracker({ chat, world, app, open, refresh }: PanelProps) {
  const t = useT()
  const members = chat?.members.filter((m) => m.controller) ?? []
  const time = world.world.worldTime
  const where = chat?.location
  const scene = chat?.options.scene
  const info = chat?.messages.findLast((m) => !m.excluded && m.info)?.info
  return (
    <section className="tracker" aria-label={t('信息追踪')}>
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
        <section>
          <header>
            <h3>{t('当前场景')}</h3>
            {world.atlas && (
              <button className="track-edit" type="button" onClick={() => open('atlas')}>
                {t('查看地图')}
                <Icon icon={faAngleRight} size={11} />
              </button>
            )}
          </header>
          {where && <strong>{where.name}</strong>}
          {time && (
            <div className="story-clock">
              {t('世界时间')} · {time}
            </div>
          )}
          {where?.description && <p>{where.description}</p>}
          {scene && <p>{scene}</p>}
        </section>
      )}
      {chat && (
        <section>
          <header>
            <h3>
              {t('会话成员')}
              {!!members.length && <small>{members.length}</small>}
            </h3>
            <button type="button" className="track-edit" onClick={() => open('chats')}>
              {t('会话设置')}
              <Icon icon={faAngleRight} size={11} />
            </button>
          </header>
          {members.map((m) => (
            <div className="track-member" key={m.id}>
              <Face name={m.data.name} image={m.data.avatar} />
              <span>{m.data.name}</span>
              <small>{t(m.controller === 'human' ? '我' : m.muted ? '已静音' : '角色')}</small>
            </div>
          ))}
          {!members.length && <small>{t('普通对话')}</small>}
        </section>
      )}
      {chat && <Watch key={chat.cursor.id} chat={chat} open={open} refresh={refresh} />}
      {chat?.cursor.leaf != null && <StoryNote key={`summary/${chat.cursor.id}`} chat={chat} />}
      {info && (
        <section className="turn-stats">
          <header>
            <h3>{t('最近回复')}</h3>
          </header>
          <dl>
            <dt>{t('输入 Token')}</dt>
            <dd>{info.input.toLocaleString()}</dd>
            <dt>{t('输出 Token')}</dt>
            <dd>{info.output.toLocaleString()}</dd>
          </dl>
        </section>
      )}
    </section>
  )
}
