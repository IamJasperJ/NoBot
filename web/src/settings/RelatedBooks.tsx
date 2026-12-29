import type { RelatedBook } from '../../../shared/imports.ts'
import type { World } from '../api.ts'
import { useT } from '../i18n.ts'
import { Toggle } from './controls.tsx'

export function RelatedBooks({
  items,
  change,
  view,
}: {
  items: RelatedBook[]
  change: (book: RelatedBook) => void
  view: (id: string) => void
}) {
  const t = useT()
  if (!items.length) return null
  return (
    <section className="stack">
      <strong>
        {t('角色卡引用的世界书')} · {items.length}
      </strong>
      <small>{t('只在点击下载时访问外部来源。解除关联会保留书库中的副本。')}</small>
      {items.map((item) => {
        const { bookId } = item
        const action = item.linked
          ? '解除关联'
          : item.bookId
            ? '关联此角色'
            : item.kind === 'remote'
              ? '下载并关联'
              : '导入并关联'
        return (
          <div className="stack" key={item.key}>
            <span>{item.title}</span>
            {item.kind === 'remote' && item.source && item.source !== item.title && <small>{item.source}</small>}
            {item.kind === 'unsupported' ? (
              <small>{t('暂不支持此来源或版本。')}</small>
            ) : item.kind === 'local' && !item.bookId ? (
              <small>{t('未匹配到本地书。可在目标世界书的「关联角色」中手动选择。')}</small>
            ) : (
              <div className="book-controls">
                <button type="button" onClick={() => change(item)}>
                  {t(action)}
                </button>
                {bookId && (
                  <button type="button" onClick={() => view(bookId)}>
                    {t('打开世界书')}
                  </button>
                )}
              </div>
            )}
          </div>
        )
      })}
    </section>
  )
}

export function AudienceLinks({
  cast,
  ids,
  persona = false,
  disabled,
  change,
}: {
  cast: World['cast']
  ids: string[]
  persona?: boolean
  disabled: boolean
  change: (id: string, enabled: boolean) => void
}) {
  const t = useT()
  const linked = new Set(ids)
  const choices = new Map(cast.map(({ id, name }) => [id, name]))
  for (const id of ids) if (!choices.has(id)) choices.set(id, `${t('不可用的角色')} · ${id.slice(0, 8)}`)
  return (
    <>
      <small>
        {t(
          persona
            ? '使用该人设时，本世界的所有对话角色都可读取符合可见性条件的条目。'
            : '角色关联只对本世界的所选角色生效。启用世界或会话范围后，该范围内的其他角色也可使用。',
        )}
      </small>
      {!choices.size && <small>{t('当前世界没有可关联的角色。')}</small>}
      {[...choices].map(([id, name]) => (
        <Toggle
          key={id}
          label={name}
          disabled={disabled}
          value={linked.has(id)}
          change={(enabled) => change(id, enabled)}
        />
      ))}
    </>
  )
}
