import './settings.css'
import { faArrowsRotate, faCircleChevronDown, faFileImport, faPlus } from '@fortawesome/free-solid-svg-icons'
import { useMemo, useRef, useState } from 'react'
import { filterSources, type ImportIssue, type Mappings } from '../../../shared/lorebook.ts'
import type { LoreEntry, StoredEntry } from '../../../src/lore/store.ts'
import { type PanelProps, request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { usePreset } from '../queries/presets.ts'
import { BookConflict } from './BookConflict.tsx'
import { CurrentBooks } from './BookList.tsx'
import { Books } from './Books.tsx'
import { Toggle, useDraft } from './controls.tsx'
import { EntryFields } from './LoreFields.tsx'
import { FilterMapping, ImportIssues, readLoreFile } from './LoreVisibility.tsx'

type Draft = { original?: StoredEntry; shared: boolean; entry: Partial<LoreEntry> }
const drafts = new Map<string, Draft>()

function fields({ id, worldId, chatId, updatedAt, ...entry }: StoredEntry) {
  return entry
}

export function Lore(props: PanelProps) {
  const t = useT()
  const [library, showLibrary] = useState<{ initial?: string }>()
  const { chat, world } = props
  const path = `/worlds/${world.world.id}/lore`
  const scope = chat ? `${path}?chat=${chat.cursor.id}` : path
  if (library) return <Books key={scope} props={props} initial={library.initial} back={() => showLibrary(undefined)} />
  return (
    <div className="stack">
      <CurrentBooks props={props} open={(initial) => showLibrary({ initial })} />
      <button type="button" onClick={() => showLibrary({})}>
        {t('世界书库')}
      </button>
      <Book key={scope} path={path} scope={scope} props={props} />
    </div>
  )
}

function Book({ path, scope, props }: { path: string; scope: string; props: PanelProps }) {
  const { world, chat, busy, notify } = props
  const t = useT()
  const confirm = useConfirm()
  const { pending, run } = useAction(props, 'books')
  const { data, error, refetch, isFetching } = useData<StoredEntry[]>(scope)
  const [scanOpen, showScan] = useState(false)
  const { data: active, error: scanError } = usePreset(
    scanOpen ? (chat?.options.promptPreset ?? world.promptPreset) : undefined,
  )
  const fileRef = useRef<HTMLInputElement>(null)
  const [incoming, setIncoming] = useState<Awaited<ReturnType<typeof readLoreFile>>>()
  const [bindings, setBindings] = useState<Mappings>([])
  const [issues, setIssues] = useState<ImportIssue[]>([])
  const [sort, sortBy] = useState('priority')
  const [draft, set] = useDraft(drafts, scope)
  const [query, search] = useState('')
  const [limit, show] = useState(40)
  const [filter, showOnly] = useState('all')
  const [shared, share] = useState(!chat)
  const sharing = !!chat && !world.rules.isDefault
  const needsChat = !chat && world.rules.isDefault
  const current = draft?.original ? data?.find((item) => item.id === draft.original?.id) : undefined
  const stale = !!draft?.original && draft.original.updatedAt !== current?.updatedAt
  const disabled = pending || busy || needsChat || stale
  const titleOf = (item: StoredEntry) => item.title || item.keys[0] || t('未命名条目')
  const edit = (item: StoredEntry) => set({ original: item, shared: item.chatId === null, entry: fields(item) })
  const matches = useMemo(() => {
    const lower = query.toLowerCase().trim()
    const filtered = (data ?? []).filter(
      (e) =>
        (filter === 'all' || filter === (e.chatId === null ? 'world' : 'chat')) &&
        (!lower ||
          [e.title, e.content, e.group, ...e.keys, ...e.secondary].some((term) => term.toLowerCase().includes(lower))),
    )
    if (sort === 'title')
      return filtered.sort((a, b) => (a.title || a.keys[0] || '').localeCompare(b.title || b.keys[0] || ''))
    if (sort === 'priority') return filtered.sort((a, b) => b.priority - a.priority)
    return filtered
  }, [data, query, filter, sort])
  const change = (item: StoredEntry, entry?: Partial<LoreEntry>) =>
    request(`${path}/${item.id}`, entry ? 'PATCH' : 'DELETE', { updatedAt: item.updatedAt, entry })
  function save() {
    if (!draft || disabled) return
    const { original, entry } = draft
    if (entry.position === 'outlet' && !entry.outletName?.trim()) return notify(t('请填写出口名称。'), 'warning')
    run(async () => {
      if (original) await change(original, entry)
      else await request(path, 'POST', { entry, chat: draft.shared ? undefined : chat?.cursor.id })
      set(undefined)
      search('')
      showOnly('all')
    }, t('条目已保存'))
  }
  async function importEntries({ source: book, total }: Awaited<ReturnType<typeof readLoreFile>>, bindings: Mappings) {
    const result = await request<{ count: number; issues?: ImportIssue[] }>(path, 'POST', {
      book,
      chat: shared ? undefined : chat?.cursor.id,
      bindings,
    })
    setIssues(result.issues ?? [])
    setIncoming(undefined)
    search('')
    showOnly('all')
    notify(
      `${t('已导入条目')} ${result.count} / ${total}${result.count < total ? t('，已跳过无效或受限条目。') : ''}`,
      result.count < total ? 'warning' : 'success',
    )
  }
  function importFile(file: File) {
    run(async () => {
      const book = await readLoreFile(file, world.world.id, t)
      if (world.cast.length && filterSources(book.source).length > 0) {
        setIncoming(book)
        setBindings([])
      } else await importEntries(book, [])
    })
  }
  if (incoming)
    return (
      <section className="stack lore-book">
        <FilterMapping book={incoming.source} world={world} bindings={bindings} change={setBindings} />
        <button
          type="button"
          disabled={disabled}
          className="primary"
          onClick={() => run(() => importEntries(incoming, bindings))}
        >
          {t('确认导入条目')}
        </button>
        <button type="button" disabled={pending} onClick={() => setIncoming(undefined)}>
          {t('取消')}
        </button>
      </section>
    )
  if (draft) {
    const { original, entry } = draft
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
            {t('取消')}
          </button>
          <button type="submit" className="primary" disabled={disabled || !entry.content?.trim()}>
            {t('保存')}
          </button>
        </div>
        {stale &&
          original &&
          (current ? (
            <BookConflict<Partial<LoreEntry>>
              key={current.updatedAt}
              base={fields(original)}
              draft={entry}
              latest={fields(current)}
              disabled={pending || busy || isFetching}
              apply={(next) => set({ ...draft, original: current, entry: next })}
            />
          ) : (
            <small role="alert">{t(isFetching ? '加载中…' : '原内容已不可用，草稿已保留。')}</small>
          ))}
        <fieldset className="stack" disabled={pending || stale}>
          {!original && sharing ? (
            <Toggle
              label={t('共享到当前世界')}
              value={draft.shared}
              change={(value) => set({ ...draft, shared: value })}
            />
          ) : (
            <small>{draft.shared ? t('当前世界') : t('仅本会话')}</small>
          )}
          <EntryFields entry={entry} world={world} edit={(patch) => set({ ...draft, entry: { ...entry, ...patch } })} />
          {original && (
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={async () => {
                const level = t(original.chatId === null ? '当前世界' : '仅本会话')
                if (
                  await confirm({
                    title: `${t('删除世界书条目')} · ${titleOf(original)}`,
                    message: `${level}\n${t('永久删除这条世界书条目？')}`,
                    confirmLabel: t('永久删除'),
                    danger: true,
                  })
                )
                  run(async () => {
                    await change(original)
                    set(undefined)
                  }, t('条目已删除'))
              }}
            >
              {t('删除')}
            </button>
          )}
        </fieldset>
      </form>
    )
  }
  if (error) return <p role="alert">{error.message || t('无法加载世界书。')}</p>
  if (!data) return <small>{t('加载中…')}</small>
  return (
    <div className="stack lore-book">
      <ImportIssues items={issues} />
      <details onToggle={(event) => showScan(event.currentTarget.open)}>
        <summary className="standout">{t('预设总预算与扫描')}</summary>
        <div className="stack">
          {scanError && <small role="alert">{scanError.message || t('无法加载预设。')}</small>}
          {active && (
            <small>
              {active.preset.name} · {t('扫描深度')} {active.preset.scanDepth}
              <br />
              {t('上下文占比（%）')} {active.preset.loreBudgetPercent} · {t('预算上限')} {active.preset.loreBudget}
            </small>
          )}
          <button type="button" onClick={() => props.open('gen')}>
            {t('生成设置')} · {t('世界书扫描')}
          </button>
        </div>
      </details>
      <hr />
      <strong>
        {t('单独添加的条目')}
        {data.length > 0 && ` · ${data.filter((e) => e.enabled).length} / ${data.length}`}
      </strong>
      <div className="setting-tools">
        <button type="button" disabled={disabled} onClick={() => set({ shared, entry: { enabled: true } })}>
          <Icon icon={faPlus} /> {t('新建条目')}
        </button>
        {data.length > 0 && (
          <>
            <small>{t('或')}</small>
            <select
              aria-label={t('选择以编辑')}
              value=""
              disabled={pending || !matches.length}
              onChange={(e) => edit(matches[Number(e.target.value)]!)}
            >
              <option value="" disabled>
                --- {t('选择以编辑')} ---
              </option>
              {matches.slice(0, limit).map((item, i) => (
                <option key={item.id} value={i}>
                  {titleOf(item)}
                </option>
              ))}
            </select>
          </>
        )}
        <IconButton
          icon={faFileImport}
          label={t('导入 JSON 或 NovelAI PNG')}
          disabled={disabled}
          onClick={() => fileRef.current?.click()}
        />
        <input
          hidden
          ref={fileRef}
          type="file"
          aria-label={t('导入世界书')}
          accept=".json,.png"
          disabled={disabled}
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) importFile(file)
            e.target.value = ''
          }}
        />
      </div>
      {sharing && <Toggle label={t('默认共享新建和导入内容')} value={shared} change={share} />}
      {data.length > 0 && (
        <search className="setting-tools lore-search">
          <input
            type="search"
            aria-label={t('搜索世界书')}
            placeholder={t('搜索世界书')}
            value={query}
            onChange={(e) => {
              search(e.target.value)
              show(40)
            }}
          />
          {sharing && (
            <select aria-label={t('筛选范围')} value={filter} onChange={(e) => showOnly(e.target.value)}>
              <option value="all">{t('全部条目')}</option>
              <option value="chat">{t('仅本会话')}</option>
              <option value="world">{t('当前世界')}</option>
            </select>
          )}
          <select aria-label={t('条目排序')} value={sort} onChange={(e) => sortBy(e.target.value)}>
            <option value="priority">{t('优先级')}</option>
            <option value="title">{t('标题')} A-Z</option>
            <option value="updated">{t('最近修改')}</option>
          </select>
          <IconButton
            icon={faArrowsRotate}
            label={t('刷新世界书')}
            disabled={isFetching || pending}
            onClick={() => void refetch()}
          />
        </search>
      )}
      {needsChat ? (
        <small>{t('请先打开会话，再添加世界书条目。')}</small>
      ) : !data.length ? null : !matches.length ? (
        <small>{t('没有匹配的条目。')}</small>
      ) : (
        <ul className="setting-entries">
          {matches.slice(0, limit).map((item) => {
            const title = titleOf(item)
            return (
              <li key={item.id}>
                <input
                  type="checkbox"
                  checked={item.enabled}
                  aria-label={`${t('启用')} · ${title}`}
                  disabled={disabled}
                  onChange={() => run(() => change(item, { ...fields(item), enabled: !item.enabled }))}
                />
                <button type="button" className="list-item" disabled={pending} onClick={() => edit(item)}>
                  <span>
                    {title}
                    <small>
                      {item.chatId === null ? t('当前世界') : t('仅本会话')} ·{' '}
                      {item.constant ? t('常驻上下文') : item.keys.join(' · ')}
                    </small>
                  </span>
                  <Icon icon={faCircleChevronDown} size={21} />
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {matches.length > limit && (
        <button type="button" onClick={() => show(limit + 40)}>
          {t('加载更多')}
        </button>
      )}
    </div>
  )
}
