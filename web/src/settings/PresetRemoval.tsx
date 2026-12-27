import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { Replacement } from '../../../src/prompt/removal.ts'
import type { PromptStore } from '../../../src/prompt/store.ts'
import { request } from '../api.ts'
import { ConfirmDialog } from '../Confirm.tsx'
import { useT } from '../i18n.ts'

import type { PresetHeader } from '../queries/presets.ts'

type Choice = PresetHeader & { label: string }

// Reimported presets can share a name. Use the same labels in the selector, manager and confirmation.
export function presetChoices(list: PresetHeader[], t: ReturnType<typeof useT>): Choice[] {
  function distinguish(items: Choice[], suffix: (p: Choice) => string) {
    const counts = new Map<string, number>()
    for (const { label } of items) counts.set(label, (counts.get(label) ?? 0) + 1)
    return items.map((p) => (counts.get(p.label) === 1 ? p : { ...p, label: `${p.label} · ${suffix(p)}` }))
  }
  const items = list.map((p) => ({ ...p, label: p.name }))
  const labeled = distinguish(items, (p) =>
    p.builtin ? t('内置') : `${t('修订')} ${p.revision} · ${t('脚本')} ${p.scripts}`,
  )
  return distinguish(labeled, (p) => `#${p.id.slice(0, 6)}`)
}

export function PresetRemoval({
  target,
  choices,
  unsaved,
  disabled,
  decide,
}: {
  target: Choice
  choices: Choice[]
  unsaved: boolean
  disabled: boolean
  decide: (choice?: Replacement) => void
}) {
  const t = useT()
  const [selected, select] = useState<Choice>()
  const { data, error, isFetching } = useQuery({
    queryKey: ['preset-removal', target.id],
    queryFn: ({ signal }) =>
      request<ReturnType<PromptStore['removal']>>(`/prompt-presets/${target.id}/removal`, 'GET', undefined, signal),
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
  })
  const stale =
    (data && data.revision !== target.revision) ||
    (selected && !choices.some((p) => p.id === selected.id && p.revision === selected.revision))
  return (
    <ConfirmDialog
      title={`${t('删除预设')} · ${target.label}`}
      danger
      disabled={disabled || isFetching || !data || !!error || !!stale}
      confirmLabel={t('永久删除')}
      onDecision={(confirmed) => {
        if (!confirmed || !data) return decide()
        decide({ token: data.token, replacement: selected ? { id: selected.id, revision: selected.revision } : null })
      }}
      message={
        error ? (
          <p role="alert">{error.message || t('读取失败，请重试。')}</p>
        ) : stale ? (
          <p role="alert">{t('预设已变动，请重新确认。')}</p>
        ) : !data ? (
          <small role="status">{t('正在读取…')}</small>
        ) : (
          <>
            {data.worlds || data.chats ? (
              <>
                <p>
                  {t('受影响的会话')} · {data.chats}　{t('受影响的世界')} · {data.worlds}
                </p>
                <label className="preset-replacement">
                  {t('替换为')}
                  <select
                    value={selected?.id ?? ''}
                    onChange={(e) => select(choices.find((p) => p.id === e.target.value))}
                  >
                    <option value="">{t('系统默认预设')}</option>
                    {choices
                      .filter((p) => p.id !== target.id)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                  </select>
                </label>
                {!selected && <small>{t('默认世界使用 Classic，自建世界使用 World。')}</small>}
                {data.inherited > 0 && (
                  <small>
                    {t('继续跟随世界的会话')} · {data.inherited}
                  </small>
                )}
                {!!selected?.scripts && <small>{t('替代预设包含助手脚本，启用兼容插件时会自动运行。')}</small>}
              </>
            ) : (
              <p>{t('没有会话或世界在使用此预设。')}</p>
            )}
            <p>{t('聊天记录和分支会保留。原预设及其脚本、正则设置和预设变量将永久删除。')}</p>
            {unsaved && <strong>{t('此预设未保存的修改也会丢失。')}</strong>}
          </>
        )
      }
    />
  )
}
