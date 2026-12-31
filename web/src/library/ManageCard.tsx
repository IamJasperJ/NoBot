import { useState } from 'react'
import type { Character } from '../../../src/characters/character.ts'
import type { PersonaStore } from '../../../src/characters/persona.ts'
import type { PanelProps } from '../api.ts'
import { request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { people } from '../queries/resources.ts'
import { Avatar, type Face, Listing } from './controls.tsx'

import { PersonaCandidates } from './PersonaCandidates.tsx'

type ManagedCard = Pick<Character, 'id' | 'name' | 'updatedAt' | 'archivedAt'>

export function ArchivedCards({ props, disabled }: { props: PanelProps; disabled: boolean }) {
  const t = useT()
  const [open, toggle] = useState(false)
  const { pending, run } = useAction(props, ...people)
  return (
    <details onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>{t('已归档角色')}</summary>
      {open && (
        <Listing<Face & ManagedCard>
          path="/characters?archived=true"
          label={t('搜索归档角色')}
          render={(item) => (
            <button
              type="button"
              className="list-item"
              aria-label={`${t('恢复角色卡')} · ${item.name}`}
              disabled={disabled || pending}
              onClick={() => run(() => archive(item, false), t('角色卡已恢复'))}
            >
              <Avatar person={item} />
              <span className="library-name">{item.name}</span>
              <span>{t('恢复')}</span>
            </button>
          )}
        />
      )}
    </details>
  )
}

function archive(card: ManagedCard, archived: boolean) {
  return request(`/characters/${card.id}`, 'PATCH', { updatedAt: card.updatedAt, archived })
}

function Binding({ props, id, disabled }: { props: PanelProps; id: string; disabled: boolean }) {
  const t = useT()
  const path = `/worlds/${props.world.world.id}/cast/${id}/persona`
  const { data, error } = useData<ReturnType<PersonaStore['get']>>(path)
  const { pending, run } = useAction(props, ...people)
  const others = props.world.cast.filter((c) => c.id !== id)
  const inherited = others.find((c) => c.id === props.app.settings.defaultPersona)
  if (error) return <small role="alert">{error.message}</small>
  if (!data) return <small>{t('加载中…')}</small>
  const save = (player: string | null, candidates: string[]) =>
    run(() => request(path, 'PUT', { player, candidates, revision: data.revision }), t('人设绑定已更新'))
  return (
    <>
      <label className="field">
        {t('固定用户人设')}
        <select
          disabled={pending || disabled}
          value={data.player ?? ''}
          onChange={(e) => {
            const player = e.target.value || null
            save(
              player,
              data.candidates.filter((p) => p !== player),
            )
          }}
        >
          <option value="">
            {t('跟随默认人设')} · {inherited?.name ?? t('不使用人设')}
          </option>
          {others.map((other) => (
            <option key={other.id} value={other.id}>
              {other.name}
            </option>
          ))}
        </select>
        <small>{t('选择后立即生效，仅用于本世界与该角色的新单聊。')}</small>
      </label>
      <PersonaCandidates
        available={others.filter((p) => p.id !== data.player)}
        value={data.candidates}
        change={(next) => save(data.player, next)}
        disabled={pending || disabled}
      />
    </>
  )
}

type Props = {
  card: Character
  props: PanelProps
  disabled: boolean
  added: (card: Character) => Promise<void>
  back: () => void
}

export function ManageCard({ card, props, disabled, added, back }: Props) {
  const t = useT()
  const confirm = useConfirm()
  const { run, pending } = useAction(props, ...people)
  const [open, toggle] = useState(false)
  const archived = card.archivedAt !== null
  async function setArchive() {
    if (
      !archived &&
      !(await confirm({
        title: t('归档角色卡'),
        message: (
          <>
            <strong>{card.name}</strong>
            <p>{t('归档后所有世界不再提供此卡供新会话选择。已保存的对话不受影响，默认人设及相关人设绑定将清除。')}</p>
          </>
        ),
        confirmLabel: t('归档'),
      }))
    )
      return
    run(
      async () => {
        await archive(card, !archived)
        back()
      },
      t(archived ? '角色卡已恢复' : '角色卡已归档'),
    )
  }
  function duplicate() {
    const name = `${card.name.slice(0, 110)} · ${t('副本')}`
    run(async () => {
      const copy = await request<Character>(`/characters/${card.id}/duplicate`, 'POST', {
        name,
        updatedAt: card.updatedAt,
      })
      await added(copy)
      back()
    }, t('角色卡已复制'))
  }
  return (
    <details onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary className="standout">{t('角色卡管理')}</summary>
      <div className="stack">
        {open && !archived && <Binding props={props} id={card.id} disabled={disabled || pending} />}
        <div className="library-bar">
          <button type="button" disabled={disabled || pending} onClick={duplicate}>
            {t('复制角色卡')}
          </button>
          <button type="button" disabled={disabled || pending} onClick={() => void setArchive()}>
            {t(archived ? '恢复角色卡' : '归档角色卡')}
          </button>
        </div>
        <small>{t('复制已保存的原卡，不复制会话、世界覆盖及人设绑定。')}</small>
      </div>
    </details>
  )
}
