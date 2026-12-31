import {
  faAddressCard,
  faFileExport,
  faFloppyDisk,
  faGlobe,
  faPlus,
  faThumbtack,
  faTrashCan,
} from '@fortawesome/free-solid-svg-icons'
import { type FormEvent, lazy, useState } from 'react'
import type { ChatSummary } from '../../../src/chats/timeline.ts'
import { AsyncSection } from '../AsyncSection.tsx'
import { sessionURL } from '../accounts/session.ts'
import { type Chat, chatPath, type PanelProps, request, useAction } from '../api.ts'
import { useRemoval } from '../chat/removal.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { selection } from '../queries/resources.ts'
import { WorldForm } from '../world/WorldSettings.tsx'
import { Avatar, ChatPreview, Listing, start } from './controls.tsx'
import { GroupMembers, planFor } from './GroupMembers.tsx'
import { GroupPortrait, Groups } from './Groups.tsx'
import { WorldSearch } from './WorldSearch.tsx'

const ChatVersions = lazy(() => import('./ChatVersions.tsx'))

const noteFields = [
  ['interval', '间隔轮数', 0, 1000, 1],
  ['depth', '注入深度', 0, 500, 4],
  ['order', '同层顺序', -100000, 100000, 100],
] as const

function Settings(props: PanelProps & { chat: Chat }) {
  const t = useT()
  const { chat, world } = props
  const { options, members, cursor } = chat
  const [plan, setPlan] = useState(() => planFor(chat))
  const original = planFor(chat)
  const group = plan.actors.length > 1
  const converting = group && original.actors.length < 2
  const [format, setFormat] = useState('jsonl')
  const [metadata, includeMetadata] = useState(false)
  const [excluded, includeExcluded] = useState(false)
  const jsonl = format !== 'text'
  const download = new URLSearchParams({ format: jsonl ? 'jsonl' : 'text' })
  if (format === 'swipes') download.set('swipes', 'true')
  if (jsonl && metadata) download.set('metadata', 'true')
  if (jsonl && excluded) download.set('excluded', 'true')
  const { run, pending } = useAction(props, ...selection, 'roster')
  const note = options.authorNote
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const value = (key: string) => String(form.get(key)).trim()
    const player = members.find((m) => m.controller === 'human')?.characterId ?? null
    const changed =
      plan.actors.length !== original.actors.length ||
      plan.actors.some((id, i) => id !== original.actors[i] || plan.muted.includes(id) !== original.muted.includes(id))
    run(
      () =>
        request(chatPath(chat), 'PATCH', {
          revision: cursor.revision,
          options: {
            ...(value('title') !== options.title && { title: value('title') }),
            pinned: form.has('pinned'),
            scene: value('scene'),
            syncWorldTime: form.has('sync'),
            ...(group
              ? { mode: plan.mode, allowSelfReplies: plan.allowSelfReplies, groupGeneration: plan.generation }
              : original.actors.length > 1
                ? { mode: 'round', allowSelfReplies: false }
                : {}),
            authorNote: value('note')
              ? {
                  text: value('note'),
                  scan: form.has('scan'),
                  role: value('role'),
                  interval: Number(value('interval')),
                  depth: Number(value('depth')),
                  order: Number(value('order')),
                }
              : null,
          },
          roster: changed ? { actors: plan.actors, muted: plan.muted, player } : undefined,
        }),
      t('会话设置已保存'),
    )
  }
  return (
    <details>
      <summary className="standout">{t('会话设置')}</summary>
      <form className="stack" onSubmit={save}>
        <label className="field">
          {t('标题')}
          <input name="title" required maxLength={120} defaultValue={options.title} />
        </label>
        <label className="row">
          <input name="pinned" type="checkbox" defaultChecked={options.pinned} />
          {t('置顶会话')}
        </label>
        {!world.rules.isDefault && (
          <label className="row">
            <input name="sync" type="checkbox" defaultChecked={options.syncWorldTime} />
            {t('同步剧情时间')}
          </label>
        )}
        <GroupMembers world={world} chat={chat} value={plan} change={setPlan} />
        {converting && <small>{t('保存后将转为群聊，沿用当前会话和全部历史。')}</small>}
        <label className="field">
          {t('场景')}
          <textarea name="scene" rows={3} defaultValue={options.scene} maxLength={40000} />
        </label>
        <label className="field">
          {t('作者注')}
          <textarea name="note" rows={3} defaultValue={note?.text} maxLength={12000} />
        </label>
        <details>
          <summary className="standout">{t('作者注设置')}</summary>
          <div className="stack">
            <label className="field">
              {t('注入身份')}
              <select name="role" defaultValue={note?.role ?? 'system'}>
                {['system', 'user', 'assistant'].map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            {noteFields.map(([key, label, min, max, defaultValue]) => (
              <label className="field" key={key}>
                {t(label)}
                <input
                  type="number"
                  required
                  min={min}
                  max={max}
                  name={key}
                  defaultValue={note?.[key] ?? defaultValue}
                />
              </label>
            ))}
            <label className="row">
              <input type="checkbox" name="scan" defaultChecked={note?.scan} />
              {t('参与世界书扫描')}
            </label>
            <small className="muted">{t('间隔 0 表示停用，清空作者注会移除这组设置。')}</small>
          </div>
        </details>
        <footer className="row">
          <button className="primary" type="submit" disabled={pending || props.busy}>
            <Icon icon={faFloppyDisk} />
            {t(converting ? '转为群聊' : '保存修改')}
          </button>
        </footer>
        {jsonl && (
          <>
            <label className="row">
              <input type="checkbox" checked={excluded} onChange={(event) => includeExcluded(event.target.checked)} />
              {t('同时导出已排除的消息')}
            </label>
            <label className="row">
              <input type="checkbox" checked={metadata} onChange={(e) => includeMetadata(e.target.checked)} />
              {t('包含会话变量和扩展数据')}
            </label>
            {metadata && (
              <small>
                {t(
                  '包含文本附件（含已排除附件）、当前分支的公开变量、导入的注入记录、消息附加字段及原文件的推理文本。分享前请检查内容。',
                )}
              </small>
            )}
            <small>{t('只导出当前路径。备选须与选中消息的可见性一致，私人批注始终不导出。')}</small>
          </>
        )}
        <footer className="library-bar">
          <select aria-label={t('导出格式')} value={format} onChange={(e) => setFormat(e.target.value)}>
            <option value="jsonl">JSONL</option>
            {world.rules.allowBranches && <option value="swipes">{t('JSONL（含备选）')}</option>}
            <option value="text">TXT</option>
          </select>
          <a href={sessionURL(`/api${chatPath(chat)}/export?${download}`)} download>
            <Icon icon={faFileExport} /> {t('导出会话')}
          </a>
        </footer>
      </form>
    </details>
  )
}

export function Chats(props: PanelProps) {
  const { world, chat, app, select, onError } = props
  const t = useT()
  const { pending, run } = useAction(props, ...selection, 'roster')
  const id = world.world.id
  const remove = useRemoval()
  const [versions, showVersions] = useState(false)
  const locked = pending || props.busy
  return (
    <section className="stack chat-library" key={id}>
      <label className="library-bar">
        <Icon icon={faGlobe} />
        {t('当前世界')}
        <select value={id} disabled={locked} onChange={(e) => void select(Number(e.target.value)).catch(onError)}>
          {app.worlds.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} · {item.chats}
            </option>
          ))}
        </select>
      </label>
      <details>
        <summary className="standout">{t('新建世界')}</summary>
        <WorldForm {...props} created={() => props.open(null)} />
      </details>
      <div className="row">
        <button type="button" disabled={locked} onClick={() => props.open('importChat')}>
          {t('导入会话')}
        </button>
        {!world.rules.isDefault && (
          <>
            <button type="button" onClick={() => props.open('world')}>
              {t('编辑世界')}
            </button>
            <button type="button" onClick={() => props.open('atlas')}>
              {t('查看地图')}
            </button>
          </>
        )}
      </div>
      <Groups key={id} {...props} />
      {chat && <Settings key={`${chat.cursor.id}:${chat.cursor.revision}`} {...props} chat={chat} />}
      <details onToggle={(event) => showVersions(event.currentTarget.open)}>
        <summary className="standout">{t('会话版本')}</summary>
        {versions && (
          <AsyncSection loading={<small>{t('加载中…')}</small>} message={t('设置面板加载失败。')}>
            <ChatVersions key={chat?.cursor.id} {...props} busy={locked} />
          </AsyncSection>
        )}
      </details>
      <WorldSearch {...props} disabled={locked} />
      <Listing<ChatSummary>
        path={`/worlds/${id}/chats`}
        label={t('搜索会话标题')}
        actions={
          <>
            <button type="button" disabled={locked} onClick={() => run(() => start(props, []))}>
              <Icon icon={faPlus} />
              {t('空白对话')}
            </button>
            <button type="button" onClick={() => props.open('cast')}>
              <Icon icon={faAddressCard} />
              {t('选角色')}
            </button>
          </>
        }
        render={(item) => {
          const updated = new Date(item.updatedAt)
          return (
            <div className="library-bar chat-row">
              <button
                type="button"
                className="list-item recent-chat"
                aria-pressed={item.id === chat?.cursor.id}
                disabled={locked}
                onClick={() => void select(id, item.id).catch(onError)}
              >
                {item.actors.length > 1 || item.groupAvatar ? (
                  <GroupPortrait faces={item.actors} avatar={item.groupAvatar} />
                ) : (
                  item.actors[0] && <Avatar person={item.actors[0]} />
                )}
                <span className="stack chat-summary">
                  <span className="library-bar">
                    <span className="library-name">{item.title}</span>
                    {item.pinned && <Icon icon={faThumbtack} size={14} aria-label={t('已置顶')} role="img" />}
                    <time dateTime={updated.toISOString()}>{updated.toLocaleString()}</time>
                  </span>
                  <ChatPreview chat={item} />
                </span>
              </button>
              <IconButton
                label={`${t('删除会话')} · ${item.title}`}
                icon={faTrashCan}
                disabled={props.busy}
                aria-disabled={locked}
                onClick={() => {
                  if (locked) return
                  run(async () => {
                    if (
                      await remove({ id: item.id, worldId: id, revision: item.revision }, item.title, { mode: 'chat' })
                    )
                      props.notify(t('会话已删除'))
                  })
                }}
              />
            </div>
          )
        }}
      />
    </section>
  )
}
