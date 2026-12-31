import { faCircleChevronDown, faMagnifyingGlass } from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, useRef, useState } from 'react'
import type { RelatedBook } from '../../../shared/imports.ts'
import { bookData, filterSources, type ImportIssue, type Mappings } from '../../../shared/lorebook.ts'
import type { CharacterData } from '../../../src/characters/character.ts'
import type { BookLibrary } from '../../../src/lore/books.ts'
import type { LoreEntry } from '../../../src/lore/store.ts'
import { type PanelProps, request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Pagination } from '../library/controls.tsx'
import { useVersioned } from '../queries/resources.ts'
import { BookConflict } from './BookConflict.tsx'
import { BookExport } from './BookExport.tsx'
import { type Book, BookList, CardBudget, Management, scoped, scopeLabels } from './BookList.tsx'
import { Drawer, Toggle } from './controls.tsx'
import { EntryFields } from './LoreFields.tsx'
import { FilterMapping, ImportIssues, readLoreFile } from './LoreVisibility.tsx'
import { usePersonaBook } from './PersonaBook.tsx'
import { AudienceLinks, RelatedBooks } from './RelatedBooks.tsx'
import './books.css'

type Page = ReturnType<BookLibrary['page']>
type Card = {
  name: string
  book: CharacterData['characterBook']
  related: RelatedBook[]
  filters: { revision: number; bindings: Mappings }
}
type ImportedBook = { id: string; count: number; skipped?: number; issues?: ImportIssue[] }
type Form =
  | { mode: 'new' }
  | { mode: 'remote' }
  | { mode: 'import'; source: unknown; name: string }
  | { mode: 'card'; actor?: string }
  | { mode: 'rename' | 'copy'; book: Book; chatId?: number }
type Editor = { id?: string; book: Book; original?: LoreEntry; entry?: Partial<LoreEntry> }

const removeLabels = {
  base: '永久删除这条世界书条目及其覆写？',
  world: '从本世界移除此条目？如果是在世界级新增的，相关会话覆写也会删除。',
  chat: '从当前覆写中删除这条世界书条目？',
}

function proposedName(raw: unknown, fallback: string) {
  const data = bookData(raw)
  return ((data && 'name' in data && typeof data.name === 'string' && data.name.trim()) || fallback).slice(0, 120)
}

function Embedded({ entries }: Pick<NonNullable<Card['book']>, 'entries'>) {
  const t = useT()
  const [limit, show] = useState(40)
  return (
    <>
      <small>{t('只读预览。提取后可单独编辑，角色卡不变。')}</small>
      <strong>
        {t('条目数')} · {entries.length}
      </strong>
      {entries.slice(0, limit).map((item, i) => {
        const title = [item.name, item.comment].find((s): s is string => typeof s === 'string' && !!s)
        return (
          <details key={i}>
            <summary>{title ?? t('未命名条目')}</summary>
            <small>{item.keys.join(' · ')}</small>
            <div className="book-description">{item.content}</div>
          </details>
        )
      })}
      {entries.length > limit && (
        <button type="button" onClick={() => show(limit + 40)}>
          {t('加载更多')}
        </button>
      )}
    </>
  )
}

const submitLabels = {
  new: '创建世界书',
  import: '导入到书库',
  remote: '导入到书库',
  card: '提取为独立世界书',
  copy: '创建副本',
  rename: '保存修改',
}

function BookForm({
  form,
  catalog,
  current,
  base,
  props,
  done,
  reportIssues,
  update,
}: {
  form: Form
  catalog: Book[]
  current?: Book
  base: string
  props: PanelProps
  done: (id?: string) => void
  reportIssues: (items: ImportIssue[]) => void
  update: (next: Form) => void
}) {
  const t = useT()
  const { pending, run } = useAction(props, 'books')
  const [card, select] = useState(form.mode === 'card' ? (form.actor ?? '') : '')
  const { data, error } = useData<Card>(card ? `${base}/cards/${card}` : null)
  const embedded = data?.book
  const sourceBook = form.mode === 'card' ? catalog.find((item) => item.cardId === card) : undefined
  const [mapping, setMapping] = useState<Mappings>()
  const bindings = mapping ?? data?.filters?.bindings ?? []
  const importBook = form.mode === 'import' ? form.source : embedded
  function saveMappings() {
    if (!data?.filters) return
    run(async () => {
      await request(`${base}/cards/${card}/filters`, 'PUT', { bindings, revision: data.filters.revision })
      setMapping(undefined)
    }, t('卡内映射已更新'))
  }
  const stale = 'book' in form && (form.book.revision !== current?.revision || form.book.scope !== current?.scope)
  const name =
    form.mode === 'rename'
      ? form.book.name
      : form.mode === 'copy'
        ? `${form.book.name.slice(0, 100)} · ${t('副本')}`
        : form.mode === 'import'
          ? form.name
          : data
            ? proposedName(data.book, data.name)
            : ''
  const [details, setDetails] = useState({ name, description: form.mode === 'rename' ? form.book.description : '' })
  function report(result: ImportedBook) {
    reportIssues(result.issues ?? [])
    props.notify(
      `${t('已导入条目')} ${result.count} · ${t('已跳过条目')} ${result.skipped ?? 0}`,
      result.skipped ? 'warning' : 'success',
    )
  }
  function relate(item: RelatedBook) {
    run(
      () => request<ImportedBook>(`${base}/cards/${card}/related`, 'POST', { key: item.key, enabled: !item.linked }),
      (result) => {
        if (!item.bookId) report(result)
        else props.notify(t(item.linked ? '已解除角色关联' : '已关联此角色'))
      },
    )
  }
  function save(values: FormData) {
    if (stale || pending || props.busy || !ready || sourceBook) return
    if (form.mode === 'remote') {
      const source = String(values.get('source')).trim()
      run(
        () => request<ImportedBook>(`${base}/remote`, 'POST', { source }),
        (result) => {
          report(result)
          done(result.id)
        },
      )
      return
    }
    const name = String(values.get('name')).trim()
    const description = String(values.get('description') ?? '')
    run(async () => {
      if (form.mode === 'rename') {
        await request(scoped(`${base}/${form.book.id}`, form.chatId), 'PATCH', {
          revision: form.book.revision,
          name,
          description,
        })
        props.notify(t('世界书已更新'))
        done(form.book.id)
        return
      }
      const path = form.mode === 'copy' ? scoped(`${base}/${form.book.id}/copy`, form.chatId) : base
      const source =
        form.mode === 'copy'
          ? { revision: form.book.revision }
          : form.mode === 'card'
            ? { characterId: card, bindings }
            : form.mode === 'import'
              ? { book: form.source, bindings }
              : { description }
      const result = await request<ImportedBook>(path, 'POST', { name, ...source })
      if (form.mode === 'import' || form.mode === 'card') report(result)
      else props.notify(t(form.mode === 'copy' ? '已创建独立副本' : '世界书已创建'))
      done(result.id)
    })
  }
  const ready = form.mode !== 'card' || !!embedded
  return (
    <form
      className="stack book-library"
      onSubmit={(e) => {
        e.preventDefault()
        save(new FormData(e.currentTarget))
      }}
    >
      <div className="spread draft-actions">
        <button type="button" disabled={pending} onClick={() => done()}>
          {t('取消')}
        </button>
        {'book' in form && <strong>{t(scopeLabels[form.book.scope])}</strong>}
        {sourceBook && sourceBook.id !== current?.id && (
          <button type="button" onClick={() => done(sourceBook.id)}>
            {t('打开已提取的世界书')}
          </button>
        )}
        {!sourceBook && (
          <button type="submit" className="primary" disabled={!ready || pending || props.busy || stale}>
            {t(submitLabels[form.mode])}
          </button>
        )}
      </div>
      {stale &&
        'book' in form &&
        (current && form.book.scope === current.scope ? (
          <BookConflict
            key={current.revision}
            disabled={pending || props.busy}
            base={{ name, description: form.mode === 'rename' ? form.book.description : '' }}
            draft={details}
            latest={
              form.mode === 'rename'
                ? { name: current.name, description: current.description }
                : { name: `${current.name.slice(0, 100)} · ${t('副本')}`, description: '' }
            }
            apply={(next) => {
              setDetails(next)
              update({ ...form, book: current })
            }}
          />
        ) : (
          <small role="alert">
            {t(current ? '当前编辑范围已改变，无法合并。请复制需要保留的内容。' : '原内容已不可用，草稿已保留。')}
          </small>
        ))}
      <fieldset className="stack" disabled={pending || stale || props.busy}>
        {form.mode === 'card' && (
          <>
            <label className="field">
              {t('选择角色卡')}
              <select
                value={card}
                onChange={(e) => {
                  setMapping(undefined)
                  select(e.target.value)
                }}
              >
                <option value="">—</option>
                {props.world.cast.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.name}
                  </option>
                ))}
              </select>
            </label>
            {error ? (
              <small role="alert">{error.message || t('无法加载世界书。')}</small>
            ) : card && !data ? (
              <small>{t('加载中…')}</small>
            ) : data && !embedded ? (
              <small>{t('这张角色卡没有内嵌世界书。')}</small>
            ) : null}
          </>
        )}
        {importBook != null && (
          <FilterMapping world={props.world} book={importBook} bindings={bindings} change={setMapping} />
        )}
        {embedded && filterSources(embedded).length > 0 && (
          <button type="button" disabled={mapping === undefined} onClick={saveMappings}>
            {t('保存卡内映射')}
          </button>
        )}
        {data && <RelatedBooks items={data.related} change={relate} view={done} />}
        {form.mode === 'remote' ? (
          <label className="field">
            {t('Chub 世界书链接或 ID')}
            <input name="source" required pattern=".*\S.*" maxLength={4096} placeholder="lorebooks/author/project" />
            <small>
              {t('支持 Chub、CharacterHub 世界书链接或 lorebooks/项目编号。导入后需要手动启用或关联角色。')}
            </small>
          </label>
        ) : (
          !sourceBook &&
          ready && (
            <label className="field">
              {t('世界书名称')}
              <input
                key={card}
                name="name"
                required
                maxLength={120}
                {...('book' in form
                  ? { value: details.name, onChange: (e) => setDetails({ ...details, name: e.target.value }) }
                  : { defaultValue: name })}
              />
            </label>
          )
        )}
        {(form.mode === 'new' || form.mode === 'rename') && (
          <label className="field">
            {t('说明')}
            <textarea
              name="description"
              rows={4}
              maxLength={40000}
              value={details.description}
              onChange={(e) => setDetails({ ...details, description: e.target.value })}
            />
          </label>
        )}
        {embedded && !sourceBook && <Embedded key={card} entries={embedded.entries} />}
      </fieldset>
    </form>
  )
}

function ReloadBook({ refresh }: Pick<PanelProps, 'refresh'>) {
  const t = useT()
  return (
    <div className="spread">
      <small role="alert">{t('世界书已更新')}</small>
      <button type="button" onClick={() => void refresh(['books'])}>
        {t('重新加载')}
      </button>
    </div>
  )
}

function Entries({
  draft,
  set,
  available,
  path,
  chatId,
  book,
  loading,
  props,
  children,
}: {
  path: string
  chatId?: number
  book: Book
  loading: boolean
  props: PanelProps
  children: ReactNode
  draft?: Editor
  set: (draft?: Editor) => void
  available: boolean
}) {
  const t = useT()
  const confirm = useConfirm()
  const { run, pending } = useAction(props, 'books')
  const [query, search] = useState('')
  const [offset, turn] = useState(0)
  const url = `${path}/entries`
  const entryPath = scoped(draft?.id ? `${url}/${draft.id}` : url, chatId)
  const page = useVersioned<Page>(
    draft ? null : scoped(`${url}?q=${encodeURIComponent(query)}&offset=${offset}&limit=40`, chatId),
    book.revision,
  )
  const detail = useVersioned<ReturnType<BookLibrary['entry']>>(draft?.id ? entryPath : null, book.revision)
  // Enabling or disabling an override does not change the request URL. Show only cached content matching the current book version to avoid including stale content in the draft.
  const data = page.data?.info.revision === book.revision ? page.data : undefined
  const outdated = !!page.data && !data && !page.isFetching && !loading && !pending
  const disabled = pending || loading || props.busy || book.readOnly || outdated || !available
  if (draft) {
    const { id } = draft
    const revision = draft.book.revision
    const latest = detail.data?.revision === book.revision ? detail.data.entry : undefined
    const entry = draft.entry ?? latest
    const scopeChanged = book.scope !== draft.book.scope
    const stale =
      scopeChanged ||
      book.revision !== revision ||
      (!!detail.data && detail.data.revision !== revision && !detail.isFetching)
    const waiting = pending || loading || props.busy || detail.isFetching
    const recovery = () => {
      if (!available || detail.error) return <small role="alert">{t('原内容已不可用，草稿已保留。')}</small>
      if (scopeChanged) return <small role="alert">{t('当前编辑范围已改变，无法合并。请复制需要保留的内容。')}</small>
      if (!id)
        return (
          <button type="button" disabled={waiting} onClick={() => set({ ...draft, book })}>
            {t('保留新条目草稿')}
          </button>
        )
      if (!latest) return waiting ? <small>{t('加载中…')}</small> : <ReloadBook refresh={props.refresh} />
      return (
        <BookConflict<Partial<LoreEntry>>
          key={book.revision}
          disabled={waiting}
          base={draft.original ?? latest}
          draft={draft.entry ?? latest}
          latest={latest}
          apply={(next) => set({ book, id, original: latest, entry: next })}
        />
      )
    }
    function save(remove = false) {
      if (!entry || disabled || stale) return
      if (!remove && entry.position === 'outlet' && !entry.outletName?.trim())
        return props.notify(t('请填写出口名称。'), 'warning')
      run(
        async () => {
          await request(entryPath, remove ? 'DELETE' : id ? 'PUT' : 'POST', remove ? { revision } : { revision, entry })
          if (!id || remove) {
            search('')
            turn(remove ? 0 : Math.floor(book.count / 40) * 40)
          }
          set(undefined)
        },
        remove ? t('条目已删除') : t('条目已保存'),
      )
    }
    return (
      <form
        className="stack lore-editor"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <div className="spread draft-actions">
          <button type="button" disabled={pending} onClick={() => set(undefined)}>
            {t(book.readOnly ? '返回条目列表' : '取消')}
          </button>
          <strong>{t(scopeLabels[draft.book.scope])}</strong>
          {!book.readOnly && (
            <button className="primary" type="submit" disabled={disabled || stale || !entry?.content?.trim()}>
              {t('保存')}
            </button>
          )}
        </div>
        {(stale || !available) && recovery()}
        {detail.error && !draft.entry ? (
          <small role="alert">{detail.error.message || t('无法加载世界书。')}</small>
        ) : !entry ? (
          !stale && <small>{t('加载中…')}</small>
        ) : (
          <fieldset className="stack" disabled={pending || loading || stale || !available || book.readOnly}>
            {id && !book.readOnly && (
              <button
                type="button"
                onClick={() =>
                  set({
                    book,
                    entry: {
                      ...entry,
                      enabled: false,
                      title: `${(entry.title || t('未命名条目')).slice(0, 110)} · ${t('副本')}`,
                    },
                  })
                }
              >
                {t('复制为停用草稿')}
              </button>
            )}
            <EntryFields
              mapped={!!id && detail.data?.mapped}
              entry={entry}
              world={props.world}
              edit={(patch) => set({ ...draft, original: draft.original ?? latest, entry: { ...entry, ...patch } })}
            />
            {id && !book.readOnly && (
              <button
                type="button"
                className="danger"
                disabled={disabled || stale}
                onClick={async () => {
                  const title = detail.data?.entry.title || detail.data?.entry.keys[0] || t('未命名条目')
                  if (
                    await confirm({
                      title: `${t('删除世界书条目')} · ${title}`,
                      message: `${book.name} · ${t(scopeLabels[book.scope])}\n${t(removeLabels[book.scope])}`,
                      confirmLabel: t(book.scope === 'base' ? '永久删除' : '删除'),
                      danger: true,
                    })
                  )
                    save(true)
                }}
              >
                {t('删除')}
              </button>
            )}
          </fieldset>
        )}
      </form>
    )
  }
  return (
    <>
      {children}
      <form
        className="setting-tools"
        onSubmit={(e) => {
          e.preventDefault()
          search(String(new FormData(e.currentTarget).get('q')).trim())
          turn(0)
        }}
      >
        <button type="button" disabled={disabled} onClick={() => set({ book, entry: { enabled: true } })}>
          {t('新建条目')}
        </button>
        <input
          type="search"
          name="q"
          defaultValue={query}
          aria-label={t('搜索书内条目')}
          placeholder={t('搜索书内条目')}
          maxLength={120}
          onChange={(e) => {
            if (!e.target.value && query) {
              search('')
              turn(0)
            }
          }}
        />
        <IconButton icon={faMagnifyingGlass} type="submit" label={t('搜索')} />
      </form>
      {page.error ? (
        <small role="alert">{page.error.message || t('无法加载世界书。')}</small>
      ) : outdated ? (
        <ReloadBook refresh={props.refresh} />
      ) : !data || pending || loading ? (
        <small>{t('加载中…')}</small>
      ) : !data.entries.length ? (
        <small>{t('没有匹配的条目。')}</small>
      ) : (
        <ul className="setting-entries">
          {data.entries.map((item) => (
            <li key={item.id}>
              <input
                type="checkbox"
                aria-label={`${t('启用此条目')} · ${item.title || t('未命名条目')}`}
                checked={item.enabled}
                disabled={disabled}
                onChange={(e) => {
                  const enabled = e.target.checked
                  run(() =>
                    request(scoped(`${url}/${item.id}`, chatId), 'PATCH', { revision: data.info.revision, enabled }),
                  )
                }}
              />
              <button className="list-item" type="button" onClick={() => set({ id: item.id, book })}>
                <span>
                  {item.title || t('未命名条目')}
                  <small>
                    {item.enabled ? t('已启用') : t('已停用')} · {item.priority} · {item.preview}
                  </small>
                </span>
                <Icon icon={faCircleChevronDown} size={18} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {data && !loading && !pending && (offset > 0 || data.more) && (
        <Pagination
          previous={offset ? () => turn(offset - 40) : undefined}
          next={data.more ? () => turn(offset + 40) : undefined}
        >
          {offset / 40 + 1}
        </Pagination>
      )}
    </>
  )
}

export function Books({ props, back, initial }: { props: PanelProps; back: () => void; initial?: string }) {
  const t = useT()
  const confirm = useConfirm()
  const { world, chat, busy, onError } = props
  const { run, pending } = useAction(props, 'books')
  const personaBook = usePersonaBook(props)
  const base = `/worlds/${world.world.id}/books`
  const [selected, select] = useState<string | undefined>(initial)
  const [worldOnly, setWorldOnly] = useState(false)
  const [form, edit] = useState<Form>()
  const [draft, setDraft] = useState<Editor>()
  const file = useRef<HTMLInputElement>(null)
  const [issues, setIssues] = useState<ImportIssue[]>([])
  const list = useData<Book[]>(scoped(base, chat?.cursor.id))
  const selectedBook = list.data?.find((b) => b.id === selected)
  const active = selectedBook ?? draft?.book
  const dual = active?.linked && active.worldLinked
  // Read the book without the session override only when both overrides are enabled and the user manually switches to world scope.
  const showWorld = dual && worldOnly
  const worldBooks = useData<Book[]>(showWorld ? base : null)
  const current = showWorld
    ? worldBooks.data?.find((b) => b.id === selected && b.revision === selectedBook?.revision)
    : selectedBook
  const book = current ?? draft?.book
  const error = list.error ?? worldBooks.error
  const loading = list.isFetching || worldBooks.isFetching
  const disabled = busy || pending || personaBook.pending || loading
  const chatId = showWorld ? undefined : chat?.cursor.id
  const path = `${base}/${selected}`
  function link(chat: number | null, enabled: boolean) {
    if (!book) return
    run(async () => {
      await request(`${path}/link`, 'PUT', { revision: book.revision, chat, enabled })
      setWorldOnly(false)
    })
  }
  async function load(file: File) {
    const { source } = await readLoreFile(file, world.world.id, t)
    edit({ mode: 'import', source, name: proposedName(source, file.name.replace(/\.(?:json|png)$/i, '')) })
  }
  if (form)
    return (
      <BookForm
        base={base}
        props={props}
        form={form}
        catalog={list.data ?? []}
        reportIssues={setIssues}
        update={edit}
        current={book}
        done={(id) => {
          edit(undefined)
          if (id) select(id)
        }}
      />
    )
  return (
    <div className="stack lore-book book-library">
      <div className="spread">
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            setDraft(undefined)
            if (selected && selected !== initial) select(undefined)
            else back()
          }}
        >
          {t(selected && selected !== initial ? '返回书库' : '返回条目列表')}
        </button>
        <strong>{book?.name ?? t('世界书库')}</strong>
      </div>
      <ImportIssues items={issues} />
      {error && !draft ? (
        <small role="alert">{error.message || t('无法加载世界书。')}</small>
      ) : !list.data || (!selected && list.isFetching) ? (
        <small>{t('加载中…')}</small>
      ) : !selected ? (
        <>
          <small>
            {t(
              world.rules.isDefault
                ? '可按角色关联世界书，也可在会话中为所有角色启用。'
                : '本世界启用后，所有会话都能使用这本书。本会话启用后，可单独覆写。',
            )}
          </small>
          <div className="book-controls">
            <button type="button" className="primary" disabled={disabled} onClick={() => edit({ mode: 'new' })}>
              {t('新建世界书')}
            </button>
            <button type="button" disabled={disabled} onClick={() => file.current?.click()}>
              {t('导入世界书')}
            </button>
            <input
              hidden
              ref={file}
              type="file"
              accept=".json,.png"
              aria-label={t('选择世界书文件')}
              onChange={(e) => {
                const file = e.target.files?.[0]
                if (file) void load(file).catch(onError)
                e.target.value = ''
              }}
            />
            <button type="button" disabled={disabled} onClick={() => edit({ mode: 'remote' })}>
              {t('从链接导入世界书')}
            </button>
            <button type="button" disabled={pending} onClick={() => edit({ mode: 'card' })}>
              {t('查看角色世界书')}
            </button>
          </div>
          <small>{t('支持常规世界书、NovelAI JSON 或 PNG、Agnai 和 Risu。')}</small>
          {!list.data.length && <small>{t('书库暂无世界书。')}</small>}
          <BookList
            books={list.data}
            props={props}
            open={(id) => {
              setWorldOnly(false)
              select(id)
            }}
          />
        </>
      ) : !book && showWorld && !loading ? (
        <ReloadBook refresh={props.refresh} />
      ) : !book || !active ? (
        <small>{loading ? t('加载中…') : t('无法加载世界书。')}</small>
      ) : (
        <Entries
          key={book.id}
          draft={draft}
          set={setDraft}
          available={!!current && !error}
          path={path}
          chatId={chatId}
          book={book}
          loading={pending || personaBook.pending || loading}
          props={props}
        >
          {book.cardId && (
            <CardBudget
              key={`${book.id}:${book.scope}`}
              book={book}
              props={props}
              url={scoped(`${path}/budget`, chatId)}
              disabled={disabled || book.readOnly}
              source={() => edit({ mode: 'card', actor: book.cardId! })}
            />
          )}
          <Management card={!!book.cardId}>
            {book.description && <small className="book-description">{book.description}</small>}
            {book.cardId && book.actors.length > 0 && (
              <small>{t('角色关联已单独生效。开启会话或世界范围后，其他角色也可使用。')}</small>
            )}
            <div className="spread">
              {!world.rules.isDefault && (
                <Toggle
                  label={t('本世界启用')}
                  value={active.worldLinked}
                  disabled={disabled}
                  change={(enabled) => link(null, enabled)}
                />
              )}
              <Toggle
                label={t('本会话启用')}
                value={active.linked}
                disabled={disabled || !chat}
                change={(enabled) => chat && link(chat.cursor.id, enabled)}
              />
            </div>
            {!chat && world.rules.isDefault && <small>{t('请先打开会话，再启用会话范围。')}</small>}
            {book.origin && (
              <small>
                {t('世界书来源')} · {book.origin.startsWith('inline/') ? t('角色卡附带数据') : book.origin}
              </small>
            )}
            <Drawer title={`${t('关联角色')} · ${book.actors.length}`}>
              <AudienceLinks
                cast={world.cast}
                ids={book.actors}
                disabled={disabled}
                change={(actor, enabled) =>
                  run(() => request(`${path}/characters/${actor}`, 'PUT', { revision: book.revision, enabled }))
                }
              />
            </Drawer>
            <Drawer title={`${t('关联人设')} · ${book.personas.length}`}>
              <AudienceLinks
                persona
                cast={world.cast}
                ids={book.personas}
                disabled={disabled}
                change={(persona, enabled) => {
                  const previous = list.data.find((item) => item.personas.includes(persona))
                  void personaBook.change(persona, previous, enabled ? book : undefined)
                }}
              />
            </Drawer>
            {dual && (
              <div className="book-controls">
                {(['world', 'chat'] as const).map((scope) => (
                  <button
                    type="button"
                    key={scope}
                    aria-pressed={book.scope === scope}
                    disabled={pending}
                    onClick={() => setWorldOnly(scope === 'world')}
                  >
                    {t(scopeLabels[scope])}
                  </button>
                ))}
              </div>
            )}
            <div className="spread">
              {!dual && <strong>{t(scopeLabels[book.scope])}</strong>}
              <small>
                {t('条目数')} {book.count} · {t('关联会话')} {book.links}
              </small>
              {book.scope !== 'base' && (
                <button
                  type="button"
                  className="danger"
                  disabled={disabled || !book.overridden}
                  onClick={async () => {
                    const message =
                      book.scope === 'world'
                        ? '清除世界级覆写？世界级新增的条目及其会话覆写也会删除。'
                        : '清除当前范围的全部覆写并恢复继承？'
                    if (
                      await confirm({
                        title: `${t('重置覆写')} · ${book.name}`,
                        message: `${t(scopeLabels[book.scope])}\n${t(message)}`,
                        confirmLabel: t('重置覆写'),
                        danger: true,
                      })
                    )
                      run(
                        () => request(scoped(`${path}/overrides`, chatId), 'DELETE', { revision: book.revision }),
                        t('覆写已重置'),
                      )
                  }}
                >
                  {t('重置覆写')}
                </button>
              )}
            </div>
            {book.readOnly ? (
              <small className="format-notice">{t('其他会话正在使用这本书。此处启用后即可单独覆写。')}</small>
            ) : (
              book.scope !== 'base' && (
                <small>
                  {!book.overridden &&
                    t(book.scope === 'chat' && book.worldLinked ? '沿用世界级内容。' : '沿用原书内容。')}{' '}
                  {t('停用会保留覆写，原书不变。')}
                </small>
              )
            )}
            <div className="book-controls">
              <button
                type="button"
                disabled={disabled || book.readOnly}
                onClick={() => edit({ mode: 'rename', book, chatId })}
              >
                {t('编辑书名和说明')}
              </button>
              <button type="button" disabled={disabled} onClick={() => edit({ mode: 'copy', book, chatId })}>
                {t('复制世界书')}
              </button>
              <BookExport path={path} chatId={chatId} props={props} disabled={pending || loading} />
              <button
                type="button"
                disabled={
                  disabled || book.worldLinked || book.links > 0 || book.actors.length > 0 || book.personas.length > 0
                }
                className="danger"
                onClick={async () => {
                  const message = book.hasOverrides ? '确认删除原书及所有已停用的覆写？' : '确认删除这本世界书？'
                  if (
                    await confirm({
                      title: `${t('删除世界书')} · ${book.name}`,
                      message: t(message),
                      confirmLabel: t('永久删除'),
                      danger: true,
                    })
                  )
                    run(async () => {
                      await request(path, 'DELETE', { revision: book.revision })
                      select(undefined)
                    }, t('世界书已删除'))
                }}
              >
                {t('删除世界书')}
              </button>
            </div>
          </Management>
          <hr />
        </Entries>
      )}
    </div>
  )
}
