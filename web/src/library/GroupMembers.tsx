import { faArrowDown, faArrowUp, faUserMinus } from '@fortawesome/free-solid-svg-icons'
import { useState } from 'react'
import { groupGeneration } from '../../../shared/group.ts'
import type { GroupInput } from '../../../src/chats/group-profiles.ts'
import type { Chat, World } from '../api.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Avatar, type Face } from './controls.tsx'

const modes = {
  natural: ['自然发言', '根据提及的名字和健谈度选择发言人。在角色卡的高级定义中调整健谈度。'],
  all: ['全员回复', '未静音成员按下方名单顺序依次回复。'],
  manual: ['手动点名', '普通消息只写入你的台词。用 @ 点名，或从写作工具指定回复。空消息接话会随机选一人。'],
  pooled: ['随机池', '优先随机选取你上次发言后尚未回复的成员。'],
  round: ['轮流', '按下方名单轮流选取一人，跳过静音成员。'],
} as const

export type GroupPlan = Pick<GroupInput, 'actors' | 'muted' | 'mode' | 'allowSelfReplies' | 'generation'>

export function planFor(chat: Chat): GroupPlan {
  const members = chat.members.filter((member) => member.controller === 'ai')
  return {
    actors: members.map((m) => m.characterId),
    muted: members.filter((m) => m.muted).map((m) => m.characterId),
    generation: chat.options.groupGeneration ?? groupGeneration.parse({}),
    mode: members.length < 2 ? 'natural' : chat.options.mode,
    allowSelfReplies: chat.options.allowSelfReplies,
  }
}

type Props = {
  world: World
  value: GroupPlan
  change: (plan: GroupPlan) => void
  chat?: Chat
  playerId?: string | null
  unavailable?: { id: string; name: string }[]
}

export function GroupMembers({ world, value, change, chat, playerId, unavailable = [] }: Props) {
  const t = useT()
  const { actors, muted, mode, allowSelfReplies } = value
  const people = new Map<string, Face>(world.cast.map((person) => [person.id, person]))
  for (const p of unavailable) people.set(p.id, { ...p, avatar: null })
  for (const m of chat?.members ?? []) people.set(m.characterId, { id: m.characterId, ...m.data })
  const [query, search] = useState('')
  const [drag, setDrag] = useState<number>()
  const generation = value.generation
  const settings = (patch: Partial<typeof generation>) => change({ ...value, generation: { ...generation, ...patch } })
  const player = playerId ?? chat?.members.find((m) => m.controller === 'human')?.characterId
  const choices = world.cast.filter((c) => c.id !== player && !actors.includes(c.id))
  const matches = choices.filter((c) => c.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  function move(index: number, direction: number) {
    const next = actors.slice()
    next.splice(index + direction, 0, next.splice(index, 1)[0]!)
    change({ ...value, actors: next })
  }
  const group = actors.length > 1
  return (
    <>
      <div className="spread">
        <strong>
          {t('群聊成员')} · {actors.length}/12
        </strong>
      </div>
      <ol className="library-list group-members">
        {actors.map((id, i) => {
          const face = people.get(id)
          const name = face?.name ?? t('不可用的成员')
          return (
            <li
              key={id}
              className="people-row"
              draggable={group}
              onDragStart={(e) => {
                e.dataTransfer.setData('text/plain', id)
                setDrag(i)
              }}
              onDragOver={(e) => {
                if (drag !== undefined) e.preventDefault()
              }}
              onDragEnd={() => setDrag(undefined)}
              onDrop={(e) => {
                e.preventDefault()
                if (drag !== undefined) move(drag, i - drag)
                setDrag(undefined)
              }}
            >
              {face && <Avatar person={face} />}
              <span className="library-name" title={name}>
                {name}
              </span>
              <label>
                <input
                  type="checkbox"
                  checked={muted.includes(id)}
                  aria-label={`${t('静音')} · ${name}`}
                  onChange={(e) =>
                    change({ ...value, muted: e.target.checked ? [...muted, id] : muted.filter((m) => m !== id) })
                  }
                />
                {t('静音')}
              </label>
              {group && (
                <>
                  <IconButton
                    icon={faArrowUp}
                    label={`${t('上移')} · ${name}`}
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                  />
                  <IconButton
                    icon={faArrowDown}
                    label={`${t('下移')} · ${name}`}
                    disabled={i === actors.length - 1}
                    onClick={() => move(i, 1)}
                  />
                </>
              )}
              <IconButton
                icon={faUserMinus}
                label={`${t('移除成员')} · ${name}`}
                onClick={() =>
                  change({ ...value, actors: actors.filter((a) => a !== id), muted: muted.filter((a) => a !== id) })
                }
              />
            </li>
          )
        })}
      </ol>
      {(choices.length > 10 || query) && (
        <input
          type="search"
          aria-label={t('搜索可添加角色')}
          placeholder={t('搜索可添加角色')}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
      )}
      <select
        aria-label={t('添加成员')}
        value=""
        disabled={actors.length >= 12 || !matches.length}
        onChange={(e) => {
          if (e.target.value) {
            change({ ...value, actors: [...actors, e.target.value] })
            search('')
          }
        }}
      >
        <option value="" disabled>
          {t(matches.length ? '添加成员' : '暂无其他可用角色')}
        </option>
        {matches.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      {chat && <small className="muted">{t('成员变动只影响本会话，原消息与署名保留。')}</small>}
      {group && (
        <>
          <label className="field">
            {t('发言顺序')}
            <select value={mode} onChange={(e) => change({ ...value, mode: e.target.value as GroupPlan['mode'] })}>
              {Object.entries(modes).map(([key, [label]]) => (
                <option key={key} value={key}>
                  {t(label)}
                </option>
              ))}
            </select>
          </label>
          <small className="muted">{t(modes[mode][1])}</small>
          <label className="field">
            {t('角色资料处理')}
            <select
              value={generation.cards}
              onChange={(e) => settings({ cards: e.target.value as typeof generation.cards })}
            >
              <option value="preset">{t('沿用聊天预设')}</option>
              <option value="swap">{t('仅使用发言角色卡')}</option>
              <option value="join">{t('合并角色卡，排除静音成员')}</option>
              <option value="joinMuted">{t('合并角色卡，包含静音成员')}</option>
            </select>
          </label>
          {(generation.cards === 'join' || generation.cards === 'joinMuted') && (
            <>
              <label className="field">
                {t('合并前缀')}
                <textarea
                  rows={2}
                  maxLength={2048}
                  value={generation.prefix}
                  onChange={(e) => settings({ prefix: e.target.value })}
                />
              </label>
              <label className="field">
                {t('合并后缀')}
                <textarea
                  rows={2}
                  maxLength={2048}
                  value={generation.suffix}
                  onChange={(e) => settings({ suffix: e.target.value })}
                />
              </label>
              <small>{t('每段资料分别展开 {{char}} 与 <FIELDNAME>，自建世界中其他角色只公开姓名和公开简介。')}</small>
            </>
          )}
          <label className="field">
            {t('自动接话间隔（秒）')}
            <input
              type="number"
              min={1}
              max={999}
              step={1}
              required
              defaultValue={generation.autoDelay}
              onChange={(e) => {
                if (e.target.validity.valid) settings({ autoDelay: e.target.valueAsNumber })
              }}
            />
          </label>
          <details>
            <summary>{t('群聊示例对话')}</summary>
            <textarea
              aria-label={t('群聊示例对话')}
              rows={4}
              maxLength={40000}
              placeholder={t('留空使用角色卡示例')}
              value={generation.examples}
              onChange={(e) => settings({ examples: e.target.value })}
            />
          </details>
          <label className="row">
            <input
              type="checkbox"
              checked={allowSelfReplies}
              onChange={(e) => change({ ...value, allowSelfReplies: e.target.checked })}
            />
            {t('自然模式允许连续发言')}
          </label>
          <small className="muted">{t('静音成员仍可被单独点名，回复后保持静音。')}</small>
        </>
      )}
    </>
  )
}
