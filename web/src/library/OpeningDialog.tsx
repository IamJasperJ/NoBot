import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { ChatStore } from '../../../src/chats/store.ts'
import { request, type World } from '../api.ts'
import { ConfirmDialog } from '../Confirm.tsx'
import { GreetingPicker } from '../chat/GreetingPicker.tsx'
import { useT } from '../i18n.ts'

export type GreetingPreview = ReturnType<ChatStore['previewGreetings']>
export type Opening = GreetingPreview & { actor: string; world: World }

export function OpeningDialog({
  choice,
  disabled,
  decide,
}: {
  choice: Opening
  disabled: boolean
  decide: (index?: number | null, player?: string | null) => void
}) {
  const t = useT()
  const [index, select] = useState(() => choice.lines[0]?.index ?? 0)
  const [player, setPlayer] = useState(choice.player)
  const path =
    player !== choice.player
      ? `/worlds/${choice.world.world.id}/cast/${choice.actor}/greetings?player=${player ?? 'none'}`
      : null
  const { data, error } = useQuery({
    queryKey: [path],
    enabled: !!path,
    gcTime: 0,
    queryFn: ({ signal }) => request<GreetingPreview>(path!, 'GET', undefined, signal),
  })
  const linked = new Set<string>(choice.candidates?.length && choice.player ? [choice.player] : [])
  for (const id of choice.candidates ?? []) linked.add(id)
  const cast = new Map(choice.world.cast.map((p) => [p.id, p.name]))
  const lines = path ? data?.lines : choice.lines
  const selected = lines?.find((line) => line.index === index)?.index ?? lines?.[0]?.index ?? null
  return (
    <ConfirmDialog
      title={t('选择新对话的开场白')}
      confirmLabel={t(lines?.length === 0 ? '创建空白对话' : '开始对话')}
      disabled={disabled || !lines || !!error}
      onDecision={(ok) => decide(ok ? selected : undefined, player)}
      message={
        <div className="stack">
          <label className="field">
            {t('本次对话的人设')}
            <select value={player ?? ''} onChange={(event) => setPlayer(event.target.value || null)}>
              <option value="">{t('不使用人设')}</option>
              {linked.size > 0 && (
                <optgroup label={t('候选人设')}>
                  {[...linked].map((id) => (
                    <option key={id} value={id}>
                      {cast.get(id)}
                    </option>
                  ))}
                </optgroup>
              )}
              {choice.world.cast
                .filter((p) => p.id !== choice.actor && !linked.has(p.id))
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </select>
          </label>
          {!player && <small>{t('未选择人设，玩家名称将显示为 User。')}</small>}
          {error ? (
            <small role="alert">{error.message}</small>
          ) : !lines ? (
            <small>{t('正在更新开场白…')}</small>
          ) : selected !== null ? (
            <GreetingPicker lines={lines} value={selected} onChange={select} />
          ) : (
            <small>{t('当前人设下没有可用的开场白。')}</small>
          )}
        </div>
      }
    />
  )
}
