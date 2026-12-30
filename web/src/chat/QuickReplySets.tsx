import { faArrowDown, faArrowUp, faPlus, faTrashCan } from '@fortawesome/free-solid-svg-icons'
import { useState } from 'react'
import type { ReplySet, ReplySetInput, ReplySetSummary } from '../../../src/play/quick-replies.ts'
import type { QuickReply } from '../../../src/play/schema.ts'
import { request, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import type { DialogTask } from './StoryTools.tsx'

const path = '/quick-reply-sets'
type Props = {
  active: boolean
  saved: QuickReply[]
  stale: boolean
  task: DialogTask
  onSave: (items: QuickReply[]) => void
  notify: (message: string) => void
}

function templates(items: QuickReply[]) {
  const normalized = items.map(({ label, text }) => ({ label: label.trim(), text: text.trim() }))
  const duplicate = new Set(normalized.map((item) => item.label)).size !== items.length
  return { normalized, duplicate, valid: !duplicate && normalized.every((item) => item.label && item.text) }
}

export function QuickReplySets({ active, saved, stale, task, onSave, notify }: Props) {
  const t = useT()
  const confirm = useConfirm()
  const list = useData<ReplySetSummary[]>(active ? path : null)
  const [draft, editChat] = useState(saved)
  const [collection, editSet] = useState<{ base?: ReplySet; value: ReplySetInput }>()
  if (!active) return null
  const base = collection?.base
  const replies = collection?.value.replies ?? draft
  const { normalized, duplicate, valid } = templates(replies)
  const dirty = collection && (!base || base.name !== collection.value.name || base.replies !== replies)
  function set(items: QuickReply[]) {
    if (collection) editSet({ ...collection, value: { ...collection.value, replies: items } })
    else editChat(items)
  }
  function patch(index: number, change: Partial<QuickReply>) {
    set(replies.map((item, i) => (i === index ? { ...item, ...change } : item)))
  }
  function move(from: number, to: number) {
    const next = replies.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    set(next)
  }

  function load(id: string) {
    task.submit(async () => {
      const record = await request<ReplySet>(`${path}/${id}`)
      editSet({ base: record, value: record })
    })
  }
  function saveCollection() {
    if (!collection) return
    const name = collection.value.name.trim()
    task.submit(async () => {
      const record = await request<ReplySet>(base ? `${path}/${base.id}` : path, base ? 'PUT' : 'POST', {
        name,
        replies: normalized,
        revision: base?.revision,
      })
      editSet({ base: record, value: record })
      await list.refetch()
      notify(t('快捷回复集合已保存'))
    })
  }
  async function remove() {
    if (
      !base ||
      !(await confirm({
        title: `${t('删除快捷回复集合')} · ${base.name}`,
        message: t('此集合将永久删除。已复制到各会话的模板不受影响。'),
        confirmLabel: t('永久删除'),
        danger: true,
      }))
    )
      return
    task.submit(async () => {
      await request(`${path}/${base.id}`, 'DELETE', { revision: base.revision })
      editSet(undefined)
      await list.refetch()
      notify(t('快捷回复集合已删除'))
    })
  }
  async function back() {
    if (
      !dirty ||
      (await confirm({
        title: t('放弃集合修改？'),
        message: t('未保存的集合修改将丢失，会话模板不受影响。'),
        confirmLabel: t('放弃修改'),
        danger: true,
      }))
    )
      editSet(undefined)
  }
  function copy(items: QuickReply[]) {
    editChat(items)
    editSet(undefined)
    notify(t('已复制到会话草稿。请检查后保存快捷回复。'))
  }
  return (
    <>
      {collection ? (
        <>
          <div className="row">
            <button type="button" onClick={() => void back()}>
              {t('返回会话模板')}
            </button>
            {base && (
              <button type="button" className="danger" onClick={() => void remove()}>
                {t('删除快捷回复集合')}
              </button>
            )}
          </div>
          <label className="field">
            {t('集合名称')}
            <input
              value={collection.value.name}
              maxLength={80}
              onChange={(e) => editSet({ ...collection, value: { name: e.target.value, replies } })}
            />
          </label>
          <small>{t('账号内所有会话均可使用此集合。修改集合不会改变已保存的会话模板。')}</small>
          {base && !dirty && <CopyOptions draft={draft} source={base} copy={copy} stale={stale} />}
        </>
      ) : (
        <>
          <div className="row quick-sets">
            <select
              aria-label={t('快捷回复集合')}
              value=""
              onChange={(e) => load(e.target.value)}
              disabled={!list.data?.length}
            >
              <option disabled value="">
                {t(list.isPending ? '加载中…' : list.data?.length ? '选择快捷回复集合' : '暂无快捷回复集合')}
              </option>
              {list.data?.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.name} · {item.size}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!valid}
              onClick={() => editSet({ value: { name: '', replies: normalized } })}
            >
              {t(draft.length ? '另存为集合' : '新建集合')}
            </button>
          </div>
          {list.error && <small role="alert">{list.error.message || t('读取失败，请重试。')}</small>}
          <small>{t('模板仅属于当前会话，可填写普通消息或单条命令。用 {{input}} 引用运行时参数。')}</small>
        </>
      )}
      {replies.map((item, index) => (
        <div className="quick-row" key={index}>
          <div className="row">
            <input
              aria-label={`${t('模板名称')} ${index + 1}`}
              placeholder={t('模板名称')}
              maxLength={64}
              value={item.label}
              onChange={(e) => patch(index, { label: e.target.value })}
            />
            <IconButton icon={faArrowUp} label={t('上移')} disabled={!index} onClick={() => move(index, index - 1)} />
            <IconButton
              icon={faArrowDown}
              label={t('下移')}
              disabled={index === replies.length - 1}
              onClick={() => move(index, index + 1)}
            />
            <IconButton
              icon={faTrashCan}
              label={t('删除模板')}
              onClick={async () => {
                if (item.label || item.text) {
                  if (
                    !(await confirm({
                      title: t('删除模板？'),
                      message: item.label || t('未命名模板'),
                      confirmLabel: t('删除'),
                      danger: true,
                    }))
                  )
                    return
                }
                set(replies.filter((_, i) => i !== index))
              }}
            />
          </div>
          <textarea
            aria-label={`${t('模板内容')} ${index + 1}`}
            placeholder={t('模板内容')}
            value={item.text}
            rows={2}
            maxLength={40000}
            onChange={(e) => patch(index, { text: e.target.value })}
          />
        </div>
      ))}
      {duplicate && <small role="alert">{t('模板名称不能重复。')}</small>}
      <button type="button" disabled={replies.length >= 80} onClick={() => set([...replies, { label: '', text: '' }])}>
        <Icon icon={faPlus} size={13} />
        {t('添加快捷回复')}
      </button>

      <div className="row">
        {collection ? (
          <button
            type="button"
            className="primary"
            disabled={!dirty || !valid || !collection.value.name.trim() || !replies.length}
            onClick={saveCollection}
          >
            {t('保存集合')}
          </button>
        ) : (
          <button type="button" className="primary" disabled={stale || !valid} onClick={() => onSave(normalized)}>
            {t('保存快捷回复')}
          </button>
        )}
      </div>
    </>
  )
}

function CopyOptions({
  source,
  draft,
  copy,
  stale,
}: {
  source: ReplySet
  draft: QuickReply[]
  copy: (items: QuickReply[]) => void
  stale: boolean
}) {
  const t = useT()
  const confirm = useConfirm()
  const [policy, choose] = useState('')
  const { valid, normalized } = templates(draft)
  // Keep chat order, replace matches in place and append new entries in collection order.
  const chat = new Map(normalized.map((item) => [item.label, item]))
  const conflicts = source.replies.filter((item) => chat.has(item.label) && chat.get(item.label)!.text !== item.text)
  const merged = new Map(chat)
  for (const item of source.replies) if (policy === 'replace' || !merged.has(item.label)) merged.set(item.label, item)
  async function replace() {
    if (
      !draft.length ||
      (await confirm({
        title: t('替换会话模板？'),
        message: t('集合内容会替换当前会话的全部模板草稿。保存快捷回复后生效。'),
        confirmLabel: t('替换会话模板'),
        danger: true,
      }))
    )
      copy(source.replies)
  }
  return (
    <>
      {valid && conflicts.length > 0 && (
        <label className="field">
          <small className="reply-conflicts">
            {t('同名模板内容不同')} · {conflicts.map((item) => item.label).join('、')}
          </small>
          <select aria-label={t('处理同名模板')} value={policy} onChange={(e) => choose(e.target.value)}>
            <option disabled value="">
              {t('请选择同名模板的处理方式')}
            </option>
            <option value="keep">{t('保留会话中的同名模板')}</option>
            <option value="replace">{t('使用集合中的同名模板')}</option>
          </select>
        </label>
      )}
      {merged.size > 80 && <small role="alert">{t('合并后超过 80 条，请先减少模板数量。')}</small>}
      {!valid && <small role="alert">{t('请先补全会话模板并处理重名后再合并。')}</small>}
      <div className="row">
        <button type="button" disabled={stale} onClick={() => void replace()}>
          {t(draft.length ? '替换会话模板' : '复制到会话')}
        </button>
        {!!draft.length && (
          <button
            type="button"
            disabled={stale || !valid || merged.size > 80 || (!policy && conflicts.length > 0)}
            onClick={() => copy([...merged.values()])}
          >
            {t('合并到会话')}
          </button>
        )}
      </div>
    </>
  )
}
