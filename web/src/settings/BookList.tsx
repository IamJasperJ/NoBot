import { faBook } from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, useState } from 'react'
import type { BookLibrary } from '../../../src/lore/books.ts'
import { type PanelProps, request, useAction, useData } from '../api.ts'
import { Icon } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { BookConflict } from './BookConflict.tsx'
import { Drawer } from './controls.tsx'

export type Book = ReturnType<BookLibrary['list']>[number]
type Summary = ReturnType<BookLibrary['active']>[number]
export const scopeLabels = { base: '原书', world: '世界级覆写', chat: '会话级覆写' }

export function scoped(path: string, chatId?: number) {
  return chatId === undefined ? path : `${path}${path.includes('?') ? '&' : '?'}chat=${chatId}`
}

export function BookList({ books, props, open }: { books: Summary[]; props: PanelProps; open: (id: string) => void }) {
  const t = useT()
  const names = new Map(props.world.cast.map(({ id, name }) => [id, name]))
  for (const member of props.chat?.members ?? []) names.set(member.characterId, member.data.name)
  return (
    <ul className="setting-entries">
      {books.map((book) => {
        const linked = book.linked || book.worldLinked || book.actors.length > 0 || book.personas.length > 0
        return (
          <li key={book.id}>
            <button type="button" className={`list-item${linked ? ' linked' : ''}`} onClick={() => open(book.id)}>
              <span>
                {book.name}
                <small>
                  {t('条目数')} {book.count}
                  {book.cardId && ` · ${names.get(book.cardId) ?? t('角色卡')}`}
                  {book.cardId && ` · ${book.cardBudget == null ? t('仅用总预算') : `${book.cardBudget} tokens`}`}
                  {!book.cardId && book.actors.length > 0 && ` · ${t('关联角色')} ${book.actors.length}`}
                  {book.personas.length > 0 && ` · ${t('关联人设')} ${book.personas.length}`}
                  {book.worldLinked && ` · ${t('本世界启用')}`}
                  {book.linked && ` · ${t('本会话启用')}`}
                  {!linked && ` · ${t('未启用')}`}
                </small>
              </span>
              <Icon icon={faBook} />
            </button>
          </li>
        )
      })}
    </ul>
  )
}

export function CurrentBooks({ props, open }: { props: PanelProps; open: (id: string) => void }) {
  const t = useT()
  const { chat, world } = props
  const books = useData<Summary[]>(scoped(`/worlds/${world.world.id}/books/active`, chat?.cursor.id))
  const visible = books.data
  if (books.error) return <small role="alert">{books.error.message || t('无法加载世界书。')}</small>
  if (books.isFetching && !books.isFetchedAfterMount) return <small>{t('加载中…')}</small>
  if (!visible?.length) return null
  return (
    <section className="book-library">
      <strong>
        {t(chat ? '当前会话使用的世界书' : '角色与世界使用的世界书')} · {visible.length}
      </strong>
      <BookList books={visible} props={props} open={open} />
    </section>
  )
}

export function CardBudget({
  book,
  url,
  props,
  disabled,
  source,
}: {
  book: Book
  url: string
  props: PanelProps
  disabled: boolean
  source: () => void
}) {
  const t = useT()
  const { pending, run } = useAction(props, 'books')
  const [draft, edit] = useState<{ value: string; revision: number; original: string }>()
  const value = draft?.value ?? String(book.cardBudget ?? '')
  const stale = !!draft && draft.revision !== book.revision
  const set = (value: string) => edit({ value, revision: book.revision, original: String(book.cardBudget ?? '') })
  const actor = props.world.cast.find((c) => c.id === book.cardId)
  return (
    <section className="stack card-budget">
      <div className="spread">
        <small>
          {actor?.name ?? t('角色卡')} · {t(scopeLabels[book.scope])}
        </small>
        <button type="button" onClick={source}>
          {t('来源与映射')}
        </button>
      </div>
      {!!(book.unmapped || book.skipped) && (
        <small role="status">
          {t('待映射')} {book.unmapped} · {t('已跳过条目')} {book.skipped}
        </small>
      )}
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault()
          if (!draft || stale || disabled || pending) return
          run(async () => {
            await request(url, 'PUT', { revision: draft.revision, budget: value === '' ? null : Number(value) })
            edit(undefined)
          }, t('本书预算已保存'))
        }}
      >
        <div className="book-budget-row">
          <label htmlFor="book-budget">
            {t('本书预算')} <small>tokens</small>
          </label>
          <input
            type="number"
            min="0"
            step="1"
            max={Number.MAX_SAFE_INTEGER}
            id="book-budget"
            placeholder={t('仅用总预算')}
            disabled={disabled || pending || stale}
            value={value}
            onChange={(e) => set(e.currentTarget.value)}
          />
          <button type="submit" disabled={disabled || pending || stale || value === String(book.cardBudget ?? '')}>
            {t('保存预算')}
          </button>
        </div>
        <small>
          {t('原卡预算')} {book.originalBudget ?? t('未设置')} · {t('留空仅受预设总预算限制，0 不分配预算。')}
        </small>
        {stale && (
          <BookConflict
            key={book.revision}
            disabled={disabled || pending}
            base={{ budget: draft.original }}
            draft={{ budget: value }}
            latest={{ budget: String(book.cardBudget ?? '') }}
            apply={(next) => set(next.budget)}
          />
        )}
      </form>
    </section>
  )
}

export function Management({ card, children }: { card: boolean; children: ReactNode }) {
  const t = useT()
  return card ? <Drawer title={t('共享与管理')}>{children}</Drawer> : children
}
