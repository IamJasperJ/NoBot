import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { type CardChoices, type CardReceipt, type CardVariant, maxCardBytes } from '../../../shared/imports.ts'
import type { Character } from '../../../src/characters/character.ts'
import { type PanelProps, request } from '../api.ts'
import { ConfirmDialog } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { people } from '../queries/resources.ts'

export const cardFiles = '.json,.png,.charx,.yaml,.yml,.byaf'

type Target = Pick<Character, 'id' | 'updatedAt'>
type Source = File | { source: string } | { ticket: string }
type Submission = { source: Source; target?: Target; variant?: number }

function send({ source, target, variant }: Submission) {
  const base = target ? `/characters/${target.id}` : '/characters'
  const endpoint = source instanceof File ? 'import' : 'remote'
  const params = new URLSearchParams({ summary: 'true' })
  if (target) params.set('updatedAt', String(target.updatedAt))
  if (variant !== undefined) params.set('variant', String(variant))
  return request<CardReceipt | CardChoices>(`${base}/${endpoint}?${params}`, 'POST', source)
}

// A selection belongs to the exact file and target revision that produced it. Remote files stay on the server.
export function useCardImport(
  { refresh, onError, notify }: Pick<PanelProps, 'refresh' | 'onError' | 'notify'>,
  saved: (card: CardReceipt) => void | Promise<void>,
) {
  const t = useT()
  const [choice, setChoice] = useState<{
    variants: CardVariant[]
    target?: Target
    source: File | { ticket: string }
  }>()
  const { mutate, isPending: pending } = useMutation({
    gcTime: 0,
    mutationFn: async (input: Submission) => {
      if (input.source instanceof File && input.source.size > maxCardBytes)
        throw new Error(t('角色卡不能超过 32 MiB。'))
      const result = await send(input)
      if ('variants' in result) {
        const source = input.source instanceof File ? input.source : result.ticket ? { ticket: result.ticket } : null
        if (!source || input.variant !== undefined) throw new Error(t('无法确认角色卡版本，请重新导入。'))
        setChoice({ source, target: input.target, variants: result.variants })
        return
      }
      setChoice(undefined)
      try {
        await saved(result)
        const { book, rules } = result
        const details = [t(input.target ? '角色卡已更新' : '已导入角色卡')]
        if (book) {
          details.push(`${t('世界书条目')} ${book.total - book.skipped} / ${book.total}`)
          if (book.skipped) details.push(`${t('已跳过条目')} ${book.skipped}`)
        }
        if (rules) details.push(`${t('内置正则')} × ${rules}`, t('在「会话菜单 → 正则规则」中启用。'))
        if (result.inactiveImages) details.push(`${t('格式异常的图片已作为附件保留')} × ${result.inactiveImages}`)
        notify(details.join(' · '), book?.skipped || result.inactiveImages ? 'warning' : 'success')
      } finally {
        await refresh(people)
      }
    },
    onError(error) {
      setChoice(undefined)
      onError(error)
    },
  })
  function submit(file: File | string, target?: Target) {
    if (pending || choice) return
    mutate({
      source: typeof file === 'string' ? { source: file } : file,
      target: target && { id: target.id, updatedAt: target.updatedAt },
    })
  }
  const dialog = choice && (
    <VariantDialog
      variants={choice.variants}
      pending={pending}
      decide={(variant) => {
        if (pending) return
        if (variant === undefined) setChoice(undefined)
        else mutate({ source: choice.source, target: choice.target, variant })
      }}
    />
  )
  return { submit, pending, dialog }
}

function VariantDialog({
  variants,
  pending,
  decide,
}: {
  variants: CardVariant[]
  pending: boolean
  decide: (index?: number) => void
}) {
  const t = useT()
  const [index, select] = useState(() => variants.find((v) => !v.invalid)?.index ?? 0)
  const item = variants.find((v) => v.index === index)
  return (
    <ConfirmDialog
      title={t('选择角色卡版本')}
      confirmLabel={t('导入所选版本')}
      disabled={pending || !item || item.invalid}
      onDecision={(ok) => decide(ok ? index : undefined)}
      message={
        <div className="stack">
          <small>{t('文件里有多份角色资料。只导入选中的一份。')}</small>
          <select
            aria-label={t('角色卡版本')}
            disabled={pending}
            value={index}
            onChange={(e) => select(Number(e.target.value))}
          >
            {variants.map((v) => (
              <option key={v.index} disabled={v.invalid} value={v.index}>
                {v.index + 1} ·{' '}
                {v.invalid ? t('无法读取此版本') : `V${v.version} · ${v.name} · ${v.alternates} ${t('备选开场白')}`}
              </option>
            ))}
          </select>
          {item && !item.invalid ? (
            <>
              <div>
                {t('描述')} · {item.description}　{t('作者备注')} · {item.notes}
              </div>
              <div>
                {t('角色标签')} · {item.tags}　{t('世界书条目')} · {item.entries}
              </div>
              <span>{t('开场白原文')}</span>
              <p className="greeting-preview">{item.opening || t('无开场白')}</p>
            </>
          ) : (
            <small role="alert">{t('无法读取此版本')}</small>
          )}
        </div>
      }
    />
  )
}
