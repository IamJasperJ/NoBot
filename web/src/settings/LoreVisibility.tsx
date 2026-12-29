import { useMemo, useState } from 'react'
import { bookData, type FilterItem, filterSources, type ImportIssue, type Mappings } from '../../../shared/lorebook.ts'
import { request, useData, type World } from '../api.ts'
import { useT } from '../i18n.ts'
import { readJSON } from './controls.tsx'

const kinds = { character: '角色', persona: '用户人设', tag: '角色标签' }
const modes = { oneOf: '任选其一', required: '必须匹配', excluded: '排除' }
const issueTypes = {
  unsupported: '不支持的可见性限制',
  unmapped: '未映射角色、人设或标签',
  empty: '正文为空',
  regex: '正则表达式无效',
  invalid: '条目格式、位置或长度无效',
}

export async function readLoreFile(file: File, world: number, t: ReturnType<typeof useT>) {
  const source =
    /\.png$/i.test(file.name) || file.type === 'image/png'
      ? await request(`/worlds/${world}/books/read`, 'POST', file)
      : await readJSON(file, t)
  const book = bookData(source)
  if (!book) throw new Error(t('世界书缺少 entries 条目。'))
  return { source, total: Object.keys(book.entries).length }
}

export function ImportIssues({ items }: { items: ImportIssue[] }) {
  const t = useT()
  const [max, show] = useState(25)
  if (!items.length) return null
  return (
    <details>
      <summary>
        {t('跳过详情')} · {items.length}
      </summary>
      {items.slice(0, max).map((item) => (
        <div key={item.index}>
          #{item.index + 1} {item.title} · {t(issueTypes[item.reason])}
        </div>
      ))}
      {max < items.length && (
        <button type="button" onClick={() => show(max + 25)}>
          {t('加载更多')}
        </button>
      )}
    </details>
  )
}

function useChoices(world: World, loadTags: boolean) {
  const tags = useData<{ tag: string }[]>(loadTags ? `/characters/tags?world=${world.world.id}` : null)
  const names = useMemo(() => {
    const seen = new Set<string>(),
      repeated = new Set<string>()
    for (const member of world.cast) {
      if (seen.has(member.name)) repeated.add(member.name)
      seen.add(member.name)
    }
    return world.cast.map(({ id, name }) => ({ id, name: repeated.has(name) ? `${name} · ${id.slice(0, 6)}` : name }))
  }, [world.cast])
  return {
    tags,
    options: (type: FilterItem['type']) =>
      type === 'tag' ? (tags.data ?? []).map(({ tag }) => ({ id: tag, name: tag })) : names,
  }
}

export function FilterMapping({
  book,
  world,
  bindings,
  change,
}: {
  book: unknown
  world: World
  bindings: Mappings
  change: (items: Mappings) => void
}) {
  const t = useT()
  const sources = useMemo(() => filterSources(book), [book])
  const { tags, options } = useChoices(
    world,
    sources.some((x) => x.type === 'tag'),
  )
  if (!sources.length) return null
  return (
    <div className="stack">
      <strong>{t('映射可见范围')}</strong>
      <small>{t('请明确选择本世界的对应身份或标签。缺少任一映射时，该条目不会生效。')}</small>
      {tags.error && <small role="alert">{tags.error.message}</small>}
      {sources.map(({ type, name }) => {
        const match = (item: Mappings[number]) => item.type === type && item.source === name
        const target = bindings.find(match)?.target ?? ''
        const choices = options(type)
        return (
          <label key={type + name} className="field">
            {t(kinds[type])} · {name}
            <select
              value={target}
              onChange={(event) => {
                const target = event.target.value
                const next = bindings.filter((item) => !match(item))
                if (target) next.push({ type, source: name, target })
                change(next)
              }}
            >
              <option value="">{t('暂不映射')}</option>
              {target && !choices.some((c) => c.id === target) && (
                <option value={target} disabled>
                  {t('目标不可用')}
                </option>
              )}
              {choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )
      })}
    </div>
  )
}

export function VisibilityRules({
  world,
  rules,
  change,
}: {
  world: World
  rules: FilterItem[]
  change: (rules: FilterItem[]) => void
}) {
  const t = useT()
  const [type, setType] = useState<FilterItem['type']>('character')
  const { tags, options } = useChoices(world, type === 'tag' || rules.some((r) => r.type === 'tag'))
  return (
    <div className="stack">
      <strong>{t('组合过滤')}</strong>
      <small>{t('先排除，再检查全部必选项和至少一个任选项。原有的角色与人设限制仍然生效。')}</small>
      {tags.error && <small role="alert">{tags.error.message}</small>}
      {rules.map((rule, index) => {
        const item = options(rule.type).find((c) => c.id === rule.name)
        const name = `${t(kinds[rule.type])} · ${item?.name ?? rule.name}`
        return (
          <div className="stack" key={rule.type + rule.name + index}>
            <label className="field">
              {name}
              <select
                value={rule.state}
                onChange={(e) =>
                  change(
                    rules.map((r, i) => (i === index ? { ...r, state: e.target.value as FilterItem['state'] } : r)),
                  )
                }
              >
                {Object.entries(modes).map(([value, label]) => (
                  <option key={value} value={value}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              aria-label={`${t('删除条件')} · ${name}`}
              onClick={() => change(rules.filter((_, i) => i !== index))}
            >
              {t('删除条件')}
            </button>
          </div>
        )
      })}
      <label className="field">
        {t('条件类型')}
        <select value={type} onChange={(e) => setType(e.target.value as FilterItem['type'])}>
          {Object.entries(kinds).map(([value, label]) => (
            <option key={value} value={value}>
              {t(label)}
            </option>
          ))}
        </select>
      </label>
      <select
        disabled={rules.length >= 100}
        aria-label={t('添加过滤条件')}
        value=""
        onChange={(e) => {
          if (e.target.value) change([...rules, { type, name: e.target.value, state: 'oneOf' }])
        }}
      >
        <option value="">{t('添加过滤条件')}</option>
        {options(type)
          .filter((c) => !rules.some((r) => r.type === type && r.name === c.id))
          .map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
      </select>
    </div>
  )
}
