import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { ChatStore } from '../../../src/chats/store.ts'
import { chatPath, type PanelProps, request, useAction } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { people } from '../queries/resources.ts'

type Versions = ReturnType<ChatStore['versions']>
type Version = Versions[number]
type Preview = ReturnType<ChatStore['previewVersion']>

const reasons = {
  manual: '手动保存',
  edit: '编辑消息前',
  messages: '删除消息前',
  subtree: '删除后续剧情前',
  turn: '撤回本轮前',
  chat: '删除会话前',
} satisfies Record<Version['reason'], string>

// 关闭版本预览时立即释放历史正文。
function useVersionData<T>(path: string) {
  return useQuery({
    queryKey: [path],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => request<T>(path, 'GET', undefined, signal),
  })
}

function VersionDetail({
  props,
  version,
  path,
  back,
}: {
  props: PanelProps
  version: Version
  path: string
  back: () => void
}) {
  const t = useT()
  const confirm = useConfirm()
  const { pending, run } = useAction(props, 'history')
  const { data, error } = useVersionData<Preview>(path)
  const [title, rename] = useState(() => `${version.title.slice(0, 108)} · ${t('副本')}`)
  const disabled = props.busy || pending
  async function purge() {
    if (
      await confirm({
        title: t('清理会话版本'),
        message: [
          `${version.title} · #${version.id} · ${new Date(version.createdAt).toLocaleString()}`,
          t('永久删除此版本及同一会话的所有更早版本。当前聊天记录和其他会话不受影响。'),
          t('此操作无法撤销。'),
        ].join('\n'),
        confirmLabel: t('永久清理'),
        danger: true,
      })
    )
      run(() => request(path, 'DELETE', { chat: version.chatId }), t('会话版本已清理'))
  }
  return (
    <section className="stack">
      <div className="library-bar">
        <button type="button" disabled={pending} onClick={back}>
          {t('返回版本列表')}
        </button>
        <small>
          {t(reasons[version.reason])} · #{version.id}
        </small>
      </div>
      <strong>{version.title}</strong>
      <small>{new Date(version.createdAt).toLocaleString()}</small>
      {error ? (
        <small role="alert">{error.message || t('读取失败，请重试。')}</small>
      ) : !data ? (
        <small>{t('加载中…')}</small>
      ) : (
        <>
          <small>{t(data.truncated ? '仅预览当前分支最近 30 条消息的纯文本。' : '当前分支的纯文本预览。')}</small>
          <ol className="version-preview" aria-label={t('版本预览')}>
            {data.messages.map((message) => (
              <li key={message.id}>
                <strong>{message.name || (message.role === 'user' ? t('我') : 'AI')}</strong>
                {message.excluded && <small> · {t('已排除')}</small>}
                <div>{message.text || t('[图片]')}</div>
                {message.more && <small>{t('此消息仅显示前 4000 个字符。')}</small>}
              </li>
            ))}
          </ol>
          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault()
              if (disabled || !title.trim()) return
              run(
                async () => {
                  await request(`${path}/restore`, 'POST', { title: title.trim() })
                  props.open(null)
                },
                t('已恢复为新会话'),
                people,
              )
            }}
          >
            <label className="field">
              {t('新会话标题')}
              <input
                required
                maxLength={120}
                value={title}
                disabled={disabled}
                onChange={(e) => rename(e.target.value)}
              />
            </label>
            <small>{t('恢复会创建独立副本，原会话保持不变。')}</small>
            <small>
              {t('保留仍可用的角色和预设关联。已删除的预设改用内置默认值。插件授权、地图进度和生成诊断不随副本恢复。')}
            </small>
            <button type="submit" className="primary" disabled={disabled || !title.trim()}>
              {t('恢复为新会话')}
            </button>
          </form>
          <button type="button" className="danger" disabled={disabled} onClick={() => void purge()}>
            {t('清理此版本及更早版本')}
          </button>
        </>
      )}
    </section>
  )
}

export default function ChatVersions(props: PanelProps) {
  const t = useT()
  const { chat, world } = props
  const [all, showAll] = useState(!chat)
  const [selected, select] = useState<number>()
  const { pending, run } = useAction(props, 'history')
  const base = `/worlds/${world.world.id}/chat-versions`
  const { data, error } = useVersionData<Versions>(chat && !all ? `${base}?chat=${chat.cursor.id}` : base)
  const version = data?.find((item) => item.id === selected)
  if (version)
    return (
      <VersionDetail props={props} version={version} path={`${base}/${version.id}`} back={() => select(undefined)} />
    )
  return (
    <section className="stack">
      <div className="library-bar">
        <select
          aria-label={t('版本范围')}
          value={all ? 'world' : 'chat'}
          disabled={!chat || pending}
          onChange={(event) => showAll(event.target.value === 'world')}
        >
          <option value="chat">{t('当前会话')}</option>
          <option value="world">{t('本世界全部（含已删除）')}</option>
        </select>
        {chat && (
          <button
            type="button"
            disabled={pending || props.busy || chat.cursor.leaf === null}
            onClick={() =>
              run(
                () => request(`${chatPath(chat)}/versions`, 'POST', { revision: chat.cursor.revision }),
                t('会话版本已保存'),
              )
            }
          >
            {t('保存当前版本')}
          </button>
        )}
      </div>
      <small>{t('每个会话最多保留 20 个版本，每个账号最多 200 个，超出时清理最早的版本。')}</small>
      {error ? (
        <small role="alert">{error.message || t('读取失败，请重试。')}</small>
      ) : !data ? (
        <small>{t('加载中…')}</small>
      ) : !data.length ? (
        <small>{t('暂无会话版本')}</small>
      ) : (
        <ul className="library-list" aria-label={t('版本列表')}>
          {data.map((item) => (
            <li key={item.id}>
              <button type="button" className="list-item" disabled={pending} onClick={() => select(item.id)}>
                <span className="stack chat-summary">
                  <span className="library-name">
                    {item.title} {item.deleted && `· ${t('会话已删除')}`}
                  </span>
                  <small>
                    {t(reasons[item.reason])} · #{item.id} · {new Date(item.createdAt).toLocaleString()}
                  </small>
                  <span>{item.preview || t('[图片]')}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
