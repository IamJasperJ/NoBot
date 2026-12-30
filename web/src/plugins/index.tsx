import { faChevronRight, faMagnifyingGlass } from '@fortawesome/free-solid-svg-icons'
import { useState, useSyncExternalStore } from 'react'
import { type PluginUpdate, type PluginView, presetRunnerId } from '../../../shared/plugins.ts'
import type { DiscoveryIssue } from '../../../src/plugins/directory.ts'
import { type PanelProps, useData } from '../api.ts'
import { Icon } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Editor } from './Editor.tsx'
import { NativeScripts } from './NativeScripts.tsx'
import { ScriptSources } from './ScriptSources.tsx'
import './plugin.css'

// Keep unsaved settings in this tab, independent of the drawer's lifetime and remote query revisions.
let drafts = new Map<string, PluginUpdate>()
const subscribers = new Set<() => void>()
function subscribe(fn: () => void) {
  subscribers.add(fn)
  return () => subscribers.delete(fn)
}
const snapshot = () => drafts

function Directory({ items, props }: { items: PluginView[]; props: PanelProps }) {
  const t = useT()
  const [selected, select] = useState<string>()
  const [query, search] = useState('')
  const [filter, setFilter] = useState('全部插件')
  const edits = useSyncExternalStore(subscribe, snapshot)
  const enabled = items.filter((p) => p.enabled).length
  const counts = {
    全部插件: items.length,
    已启用: enabled,
    已停用: items.length - enabled,
    未保存: items.filter((p) => edits.has(p.id)).length,
  }
  const multiple = items.length > 1
  const current = items.find((p) => p.id === selected) ?? items[0]!
  const term = query.trim().toLowerCase()
  const visible = items.filter((p) => {
    if (filter === '未保存' && !edits.has(p.id)) return false
    if (filter === '已启用' && !p.enabled) return false
    if (filter === '已停用' && p.enabled) return false
    return !term || [p.name, p.id, p.description].some((s) => s.toLowerCase().includes(term))
  })

  function change(next?: PluginUpdate) {
    // A slow save must not clear a newer draft made after switching editors.
    if (!next && edits.get(current.id) !== drafts.get(current.id)) return
    drafts = new Map(drafts)
    if (next) drafts.set(current.id, next)
    else drafts.delete(current.id)
    for (const fn of subscribers) fn()
  }
  return (
    <div className="plugin-manager" data-multiple={multiple} data-open={selected === current.id}>
      {multiple && (
        <section className="plugin-directory" aria-label={t('插件列表')}>
          <div className="plugin-filters">
            <label className="plugin-search">
              <Icon icon={faMagnifyingGlass} size={13} />
              <input
                type="search"
                placeholder={t('搜索插件')}
                aria-label={t('搜索插件')}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && query) e.stopPropagation()
                }}
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <select aria-label={t('筛选插件')} value={filter} onChange={(e) => setFilter(e.target.value)}>
              {Object.entries(counts).map(([key, total]) => (
                <option value={key} key={key}>
                  {t(key)} · {total}
                </option>
              ))}
            </select>
          </div>
          <div className="plugin-list">
            {!visible.length && <p className="muted">{t('没有匹配项')}</p>}
            {visible.map((p) => {
              const error = p.error || p.enabled !== p.active
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-label={p.name}
                  aria-current={current.id === p.id}
                  onClick={() => select(p.id)}
                >
                  <span className="plugin-state" data-state={error ? 'error' : p.active ? 'on' : 'off'} />
                  <span>
                    <strong>{p.name}</strong>
                    <small>
                      {t(error ? '运行异常' : p.enabled ? '已启用' : '已停用')}
                      {edits.has(p.id) && <em> · {t('未保存')}</em>}
                    </small>
                  </span>
                  <Icon icon={faChevronRight} size={11} />
                </button>
              )
            })}
          </div>
        </section>
      )}
      <Editor
        key={current.id + (selected ? '/selected' : '/default')}
        plugin={current}
        props={props}
        draft={edits.get(current.id)}
        change={change}
        back={multiple ? () => select(undefined) : undefined}
      />
    </div>
  )
}
export function Plugins(props: PanelProps) {
  const t = useT()
  const plugins = useData<PluginView[]>('/plugins')
  const runner = plugins.data?.find((item) => item.id === presetRunnerId)
  const items = plugins.data?.filter((item) => item.id !== presetRunnerId) ?? []
  const active = items.find((item) => item.active && item.panel?.start === 'preset')
  const issues = useData<DiscoveryIssue[]>('/plugins/issues')
  function failure(query: typeof plugins | typeof issues, message: string) {
    if (!query.error) return null
    return (
      <div className="row">
        <small role="alert">{query.error.message || message}</small>
        <button type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {t('重试')}
        </button>
      </div>
    )
  }
  return (
    <div className="plugin-panel">
      {failure(issues, t('无法读取插件目录问题。'))}
      {issues.data?.map(({ directory, reason }) => (
        <small role="alert" key={directory}>
          {directory} · {reason === 'duplicate' ? t('插件 ID 重复') : t('插件目录无效')}
        </small>
      ))}
      {failure(plugins, t('无法加载插件。'))}
      {plugins.isPending && <small>{t('加载中…')}</small>}
      {runner && <NativeScripts runner={runner} active={active} props={props} />}
      {props.chat && (
        <ScriptSources
          key={props.chat.cursor.id}
          chat={props.chat}
          props={props}
          running={!!(active || runner?.active)}
        />
      )}
      {plugins.data && !items.length && <p className="muted">{t('暂无可用插件')}</p>}
      {!!items.length && <Directory items={items} props={props} />}
    </div>
  )
}
