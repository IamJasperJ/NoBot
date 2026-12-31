import { faCircleXmark, faImage, faTags } from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { Character } from '../../../src/characters/character.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { AvatarImage } from '../workspace/face.tsx'

function cardDate(seconds: number) {
  const date = new Date(seconds * 1000)
  return Number.isNaN(date.getTime()) ? String(seconds) : date.toLocaleString()
}

export function CardMetadata({ value }: { value: NonNullable<Character['v3']> }) {
  const t = useT()
  const [opened, show] = useState(false)
  const {
    creation_date: created,
    modification_date: modified,
    source,
    assets,
    creator_notes_multilingual: notes,
  } = value
  if (
    created === undefined &&
    modified === undefined &&
    !source?.length &&
    !assets?.length &&
    !Object.keys(notes ?? {}).length
  )
    return null
  return (
    <details onToggle={(e) => show(e.currentTarget.open)}>
      <summary className="standout">{t('导入信息（V3）')}</summary>
      {opened && (
        <div className="stack card-metadata">
          {created !== undefined && (
            <small>
              {t('原卡创建时间')} · {cardDate(created)}
            </small>
          )}
          {modified !== undefined && (
            <small>
              {t('原卡修改时间')} · {cardDate(modified)}
            </small>
          )}
          {source?.length ? (
            <div>
              {t('角色卡来源')}
              {source.map((s, i) => (
                <div key={i}>{s}</div>
              ))}
            </div>
          ) : null}
          {Object.entries(notes ?? {}).map(([language, text]) => (
            <div key={language}>
              <small>
                {t('多语言作者备注')} · {language}
              </small>
              <div>{text}</div>
            </div>
          ))}
          {assets?.length ? (
            <div>
              <small>
                {t('保留的素材数量')} · {assets.length}
              </small>
              {assets.map((asset, i) => (
                <div key={i}>
                  {asset.name} · {asset.type} · {asset.ext}
                </div>
              ))}
            </div>
          ) : null}
          <small>{t('仅显示原卡记录，不会访问外部地址或加载素材。')}</small>
        </div>
      )}
    </details>
  )
}

export function Portrait({ image, children }: { image?: string | null; children?: ReactNode }) {
  const t = useT()
  const input = useRef<HTMLInputElement>(null)
  const [file, select] = useState<File>()
  const [preview, setPreview] = useState<string>()
  useEffect(() => {
    if (!file) {
      setPreview(undefined)
      return
    }
    // Local previews use data URLs to respect the image policy.
    const reader = new FileReader()
    reader.onload = () => setPreview(String(reader.result))
    reader.readAsDataURL(file)
    return () => reader.abort()
  }, [file])
  const [reset, restore] = useState(false)
  return (
    <div className="card-portrait">
      <button
        type="button"
        className="avatar"
        aria-label={t('选择头像')}
        title={file?.name ?? t('上传头像')}
        onClick={() => input.current?.click()}
      >
        {preview ? (
          <img src={preview} alt="" />
        ) : image && !reset ? (
          <AvatarImage image={image} />
        ) : (
          (children ?? <Icon icon={faImage} size={23} />)
        )}
      </button>
      <input
        ref={input}
        type="file"
        name="avatar"
        hidden
        aria-label={t('上传头像')}
        accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
        onChange={(e) => select(e.target.files?.[0])}
      />
      {image && !file && (
        <label>
          <input type="checkbox" name="remove" checked={reset} onChange={(e) => restore(e.target.checked)} />
          {t(children ? '恢复拼图' : '移除头像')}
        </label>
      )}
    </div>
  )
}

export function Tags({ initial, group = false }: { initial: string[]; group?: boolean }) {
  const t = useT()
  const [tags, setTags] = useState(initial)
  const [draft, write] = useState('')
  const tag = draft.trim()
  const canAdd = tag && !tags.includes(tag) && tags.length < 100
  function add() {
    setTags([...tags, tag])
    write('')
  }
  return (
    <div className="field">
      <div className="library-bar tag-controls">
        <input
          aria-label={t(group ? '群组标签' : '角色标签')}
          placeholder={t('添加标签')}
          maxLength={120}
          value={draft}
          disabled={tags.length >= 100}
          onChange={(event) => write(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              if (canAdd) add()
            }
          }}
        />
        <IconButton label={t('添加标签')} icon={faTags} onClick={add} disabled={!canAdd} />
      </div>
      {tags.length > 0 && (
        <div className="row card-tags">
          {tags.map((item) => (
            <button
              key={item}
              type="button"
              title={t('移除标签')}
              onClick={() => setTags(tags.filter((value) => value !== item))}
            >
              <input type="hidden" name="tags" value={item} />
              {item}
              <Icon icon={faCircleXmark} size={13} />
            </button>
          ))}
        </div>
      )}
      {canAdd && <input type="hidden" name="tags" value={tag} />}
    </div>
  )
}
