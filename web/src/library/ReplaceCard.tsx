import { useRef, useState } from 'react'
import type { Character } from '../../../src/characters/character.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { cardFiles } from './CardImport.tsx'

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined
}

// A card's provenance is an editable hint. Never load third-party assets or contact the host on open.
function sourceFor(card: Character) {
  const ext = card.extensions
  const chub = field(ext.chub, 'full_path')
  if (typeof chub === 'string' && chub.trim())
    return `https://chub.ai/characters/${chub.replace(/^\/?(?:characters\/)?/, '')}`
  if (typeof ext.pygmalion_id === 'string' && ext.pygmalion_id) return `https://pygmalion.chat/${ext.pygmalion_id}`
  if (typeof ext.github_repo === 'string' && ext.github_repo) return `https://github.com/${ext.github_repo}`
  const risu = field(ext.risuai, 'source')
  const slug = field(ext.perchance_data, 'slug')
  const sources = [ext.source_url, ...(Array.isArray(risu) ? risu : []), ...(card.v3?.source ?? [])]
  for (const value of sources) {
    if (typeof value !== 'string') continue
    if (value.startsWith('risurealm:')) return `https://realm.risuai.net/character/${value.slice('risurealm:'.length)}`
    const url = URL.parse(value)
    if (url?.protocol === 'https:' && !url.username && !url.password) return value
  }
  return typeof slug === 'string' && slug
    ? `https://perchance.org/ai-character-chat?data=${encodeURIComponent(slug)}`
    : ''
}

type Props = {
  card: Character
  disabled: boolean
  submit: (file: File | string, card: Character) => void
}

export function ReplaceCard({ card, disabled, submit }: Props) {
  const t = useT()
  const confirm = useConfirm()
  const picker = useRef<HTMLInputElement>(null)
  const [source, setSource] = useState(() => sourceFor(card))
  async function replace(file: File | string) {
    if (disabled) return
    const online = typeof file === 'string'
    if (
      !(await confirm({
        title: t('替换角色卡'),
        message: (
          <>
            <strong>{card.name}</strong>
            <p>{online ? file : file.name}</p>
            <p>{t('将替换原卡资料并丢弃未保存的修改。角色 ID、会话和群聊成员关系会保留。')}</p>
          </>
        ),
        confirmLabel: t('确认替换'),
        danger: true,
      }))
    )
      return
    submit(file, card)
  }
  return (
    <details>
      <summary className="standout">{t('从来源更新')}</summary>
      <div className="stack">
        <label className="field">
          {t('角色卡链接或 ID')}
          <input
            maxLength={4096}
            placeholder="https://chub.ai/characters/…"
            value={source}
            onChange={(event) => setSource(event.target.value)}
            disabled={disabled}
          />
        </label>
        <div className="library-bar">
          <button type="button" disabled={disabled || !source.trim()} onClick={() => void replace(source.trim())}>
            {t('从链接更新')}
          </button>
          <button type="button" disabled={disabled} onClick={() => picker.current?.click()}>
            {t('从本地文件更新')}
          </button>
          <input
            type="file"
            accept={cardFiles}
            hidden
            ref={picker}
            aria-label={t('选择替换文件')}
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void replace(file)
            }}
          />
        </div>
      </div>
    </details>
  )
}
