import { useState } from 'react'
import type { SavedPrompt } from '../../../src/chats/metadata.ts'
import type { PromptList } from '../../../src/play/injection-exchange.ts'
import { request, useData } from '../api.ts'
import { useT } from '../i18n.ts'
import type { DialogTask } from './StoryTools.tsx'

type Props = { path: string; revision: number; stale: boolean; task: DialogTask; done: () => Promise<void> }
export function PromptInjections(props: Props) {
  const t = useT()
  const list = useData<PromptList>(props.path)
  if (list.error) return <small role="alert">{list.error.message}</small>
  if (!list.data || (list.isFetching && list.data.revision !== props.revision)) return <small>{t('加载中…')}</small>
  if (list.data.revision !== props.revision)
    return <small role="alert">{t('会话已变化，请复制草稿并重新打开。')}</small>
  return <Edit {...props} initial={list.data} />
}
function Edit({ initial, path, revision, stale, task, done }: Props & { initial: PromptList }) {
  const t = useT()
  const [items, setItems] = useState(initial.active)
  const [discard, setDiscard] = useState<string[]>([])
  const edit = (index: number, patch: Partial<SavedPrompt>) =>
    setItems((current) => current.map((p, i) => (index === i ? { ...p, ...patch } : p)))
  const save = () =>
    task.submit(async () => {
      await request(path, 'PUT', { revision, active: items, discard })
      await done()
    })
  const pending = initial.pending.filter((entry) => !discard.includes(entry.id))
  const ids = new Set(items.map((p) => p.id.trim()))
  const total = items.reduce((sum, p) => sum + p.content.length, 0)
  const valid =
    items.length <= 64 &&
    ids.size === items.length &&
    total <= 64000 &&
    !pending.some((p) => ids.has(p.id)) &&
    items.every((p) => p.id.trim() === p.id && p.id && p.content.trim())
  return (
    <>
      <small>{t('仅用于本会话。导入的注入需要手动启用，预览不会消耗单次注入。')}</small>
      {pending.map(({ id, item }) => (
        <div className="quick-row" key={id}>
          <strong>{id}</strong>
          {item ? (
            <>
              <pre className="quick-source">{item.content}</pre>
              <small>
                {item.position} · {item.role} · {item.depth}
              </small>
            </>
          ) : (
            <small>{t('包含不支持的字段或脚本条件，已保留，无法启用。')}</small>
          )}
          <div className="row">
            {item && (
              <button
                type="button"
                disabled={items.length >= 64}
                onClick={() => {
                  setItems([...items, item])
                  setDiscard([...discard, id])
                }}
              >
                {t('加入会话')}
              </button>
            )}
            <button type="button" onClick={() => setDiscard([...discard, id])}>
              {t('移除')}
            </button>
          </div>
        </div>
      ))}
      {items.map((p, i) => (
        <div className="quick-row" key={i}>
          <div className="row">
            <input
              aria-label={t('注入标识')}
              maxLength={128}
              value={p.id}
              onChange={(e) => edit(i, { id: e.target.value })}
            />
            <button type="button" onClick={() => setItems(items.filter((_, j) => j !== i))}>
              {t('移除')}
            </button>
          </div>
          <textarea
            aria-label={t('注入正文')}
            rows={3}
            value={p.content}
            maxLength={12000}
            onChange={(e) => edit(i, { content: e.target.value })}
          />
          <div className="row">
            <select
              aria-label={t('插入位置')}
              value={p.position}
              onChange={(e) => edit(i, { position: e.target.value as SavedPrompt['position'] })}
            >
              <option value="before">{t('主提示前')}</option>
              <option value="after">{t('主提示后')}</option>
              <option value="in_chat">{t('聊天深度')}</option>
              <option value="none">{t('不插入')}</option>
            </select>
            {p.position === 'in_chat' && (
              <input
                type="number"
                aria-label={t('深度')}
                min={0}
                max={500}
                value={p.depth}
                onChange={(e) => edit(i, { depth: Number(e.target.value) })}
              />
            )}
            <select
              aria-label={t('消息角色')}
              value={p.role}
              onChange={(e) => edit(i, { role: e.target.value as SavedPrompt['role'] })}
            >
              {['system', 'user', 'assistant'].map((role) => (
                <option key={role}>{role}</option>
              ))}
            </select>
          </div>
          <div className="row">
            <label>
              <input
                type="checkbox"
                checked={p.should_scan}
                onChange={(e) => edit(i, { should_scan: e.target.checked })}
              />
              {t('参与世界书扫描')}
            </label>
            <label>
              <input type="checkbox" checked={p.once} onChange={(e) => edit(i, { once: e.target.checked })} />
              {t('仅下一次成功生成')}
            </label>
          </div>
        </div>
      ))}
      {!valid && <small role="alert">{t('标识须唯一、正文不能为空，合计最多 64000 字符。')}</small>}
      <div className="row">
        <button
          type="button"
          disabled={items.length >= 64}
          onClick={() =>
            setItems([
              ...items,
              { id: '', content: '', role: 'system', position: 'after', depth: 4, once: false, should_scan: false },
            ])
          }
        >
          {t('添加注入')}
        </button>
        <button type="button" className="primary" disabled={stale || !valid} onClick={save}>
          {t('保存注入')}
        </button>
      </div>
    </>
  )
}
