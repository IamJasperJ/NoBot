import { faTrashCan } from '@fortawesome/free-solid-svg-icons'
import { Icon } from '../IconButton.tsx'
import './variables.css'
import { useState } from 'react'
import { jsonValue, type PublicScope, publicScopes, type VariableDocument } from '../../../shared/variables.ts'
import type { VariableChange, VariableSettings, VariableView } from '../../../src/variables/schema.ts'
import { type Chat, chatPath, type PanelProps, request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { Drawer, Toggle } from '../settings/controls.tsx'

const scopes: Record<PublicScope, string> = {
  world: '当前世界',
  global: '全局共享',
  preset: '当前世界的预设',
  message: '单条消息',
}
type Draft = { name: string; value: string; json: boolean; existing: boolean; revision: number; token?: string }
function parse(draft: Draft) {
  if (!draft.json) return draft.value
  try {
    return jsonValue.safeParse(JSON.parse(draft.value)).data
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}
export function Variables(props: PanelProps) {
  const t = useT()
  const { chat } = props
  if (!chat) return <p>{t('请先打开会话，再编辑变量。')}</p>
  return <Editor key={chat.cursor.id} chat={chat} props={props} />
}

function Editor({ chat, props }: { chat: Chat; props: PanelProps }) {
  const t = useT()
  const confirm = useConfirm()
  const { pending, run } = useAction(props, 'chat', 'variables')
  const { revision } = chat.cursor
  const path = chatPath(chat)
  const { data, error } = useData<VariableView & { revision: number }>(`${path}/variables?revision=${revision}`)
  const [owner, setOwner] = useState('')
  const scope = publicScopes.find((s) => s === owner)
  const [at, choose] = useState('')
  const message = scope === 'message' && at ? `&message=${at}` : ''
  const scoped = useData<VariableDocument & { revision: number }>(
    scope ? `${path}/variables/${scope}?revision=${revision}${message}` : null,
  )
  const [draft, edit] = useState<Draft>()
  const [command, setCommand] = useState('')
  if (error) return <p role="alert">{error.message}</p>
  if (!data) return <small>{t('加载中…')}</small>
  if (scope && scoped.isPending) return <small>{t('加载中…')}</small>
  if (data.revision !== revision || (scope && scoped.data && scoped.data.revision !== revision))
    return (
      <button type="button" onClick={() => void props.refresh(['variables', 'chat'])}>
        {t('刷新会话')}
      </button>
    )
  const { macros, tools } = data
  const document = scope ? scoped.data : undefined
  const entries = document
    ? Object.entries(document.values).map(([name, value]) => ({
        name,
        value: typeof value === 'string' ? value : JSON.stringify(value),
        json: typeof value !== 'string',
      }))
    : data.entries
        .filter((v) => (v.characterId ?? '') === owner)
        .map(({ name, value }) => ({ name, value, json: false }))
  const parsed = draft && parse(draft)
  const duplicate = draft && !draft.existing && entries.some((v) => v.name === draft.name.trim())
  const stale = draft && (draft.revision !== revision || draft.token !== document?.token)
  const actors = chat.members.filter((m) => m.controller === 'ai')
  const set = (change: VariableChange | VariableSettings) =>
    run(async () => {
      await request(`${path}/variables`, 'PUT', { revision, change })
      edit(undefined)
    }, t('变量已更新'))
  function write(name: string, remove = false) {
    if (scope && document) {
      const patch = remove ? { name, remove: true } : { name, value: parsed }
      run(async () => {
        await request(`${path}/variables/${scope}?revision=${revision}${message}`, 'PUT', {
          revision,
          token: document.token,
          patch,
        })
        edit(undefined)
      }, t('变量已更新'))
    } else if (!scope)
      set({
        name,
        characterId: owner || null,
        value: remove ? null : draft?.json ? JSON.stringify(parsed) : draft!.value,
      })
  }
  return (
    <fieldset className="stack" disabled={pending || props.busy}>
      <small>
        {t(
          scope === 'global'
            ? '全局变量在所有世界间共享，请勿保存剧情私密信息。'
            : scope === 'message'
              ? '只附着在选中的消息上。getmessagevar 读取当前末条消息。'
              : scope
                ? '此范围内的会话共享变量，不随分支回滚。'
                : '变量跟随当前剧情分支。角色私有值仅供该角色使用。',
        )}
      </small>
      <label className="field">
        {t('变量范围')}
        <select aria-label={t('变量范围')} value={owner} disabled={!!draft} onChange={(e) => setOwner(e.target.value)}>
          <option value="">{t('会话共享')}</option>
          {publicScopes.map((s) => (
            <option key={s} value={s} disabled={s === 'message' && !chat.cursor.leaf}>
              {t(scopes[s])}
            </option>
          ))}
          {actors.map((a) => (
            <option key={a.id} value={a.characterId}>
              {t('角色私有')} · {a.data.name}
            </option>
          ))}
        </select>
      </label>
      {scope === 'message' && (
        <label className="field">
          {t('目标消息')}
          <select disabled={!!draft} value={at} onChange={(e) => choose(e.target.value)}>
            <option value="">{t('当前末条消息')}</option>
            {chat.messages
              .slice()
              .reverse()
              .map((m) => (
                <option key={m.id} value={m.id}>
                  #{m.id} · {m.content.slice(0, 42)}
                </option>
              ))}
          </select>
        </label>
      )}
      {scope && scoped.error ? (
        <small role="alert">{scoped.error.message}</small>
      ) : draft ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            if (!duplicate && !stale && parsed !== undefined) write(draft.name)
          }}
        >
          <label className="field">
            {t('变量名')}
            <input
              required
              readOnly={draft.existing}
              maxLength={64}
              value={draft.name}
              onChange={(e) => edit({ ...draft, name: e.target.value })}
            />
            <small>{t('可用文字、数字、点、短横线和下划线。')}</small>
            {duplicate && <small role="alert">{t('该范围已有同名变量，请直接编辑原值。')}</small>}
            {stale && <small role="alert">{t('会话已变化，请取消后重新编辑。')}</small>}
          </label>
          <label className="field">
            {t('变量值')}
            <textarea
              rows={4}
              maxLength={4000}
              value={draft.value}
              onChange={(e) => edit({ ...draft, value: e.target.value })}
            />
          </label>
          <Toggle label={t('结构化 JSON')} value={draft.json} change={(json) => edit({ ...draft, json })} />
          {parsed === undefined && <small role="alert">{t('JSON 格式无效或超过大小、层级限制。')}</small>}
          <div className="row">
            <button type="button" onClick={() => edit(undefined)}>
              {t('取消')}
            </button>
            <button
              type="submit"
              className="primary"
              disabled={!draft.name.trim() || duplicate || stale || parsed === undefined}
            >
              {t('保存')}
            </button>
          </div>
        </form>
      ) : (
        <>
          {entries.map((entry) => (
            <div key={entry.name} className="variable-row">
              <button
                type="button"
                className="list-item"
                onClick={() => edit({ ...entry, existing: true, revision, token: document?.token })}
              >
                <strong>{entry.name}</strong> <small>{entry.value.slice(0, 60)}</small>
              </button>
              <button
                className="icon variable-delete"
                type="button"
                aria-label={t('删除')}
                title={`${t('删除变量')} · ${entry.name}`}
                onClick={async () => {
                  const actor = actors.find((a) => a.characterId === owner)
                  const source = scope
                    ? t(scopes[scope])
                    : actor
                      ? `${t('角色私有')} · ${actor.data.name}`
                      : t('会话共享')
                  if (
                    await confirm({
                      title: `${t('删除变量')} · ${entry.name}`,
                      message: `${source}\n${t(scope ? '要从这个范围删除变量吗？' : '要从当前剧情分支中删除此变量吗？')}`,
                      confirmLabel: t('删除'),
                      danger: true,
                    })
                  )
                    write(entry.name, true)
                }}
              >
                <Icon icon={faTrashCan} size={13} />
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() =>
              edit({ name: '', value: '', json: false, existing: false, revision, token: document?.token })
            }
          >
            {t('添加变量')}
          </button>
          {scope ? (
            <code>{`{{get${scope}var::name::key}}`}</code>
          ) : (
            <>
              <Toggle
                label={t('允许已启用的预设提示块写入变量')}
                value={macros}
                change={(macros) => set({ macros, tools })}
              />
              <Toggle label={t('允许 AI 通过工具写入变量')} value={tools} change={(tools) => set({ macros, tools })} />
              <small>{t('授权适用于本会话的所有分支。仅成功的回复会提交变更。')}</small>
              <small>{t('世界书中的 setvar 自动写入当前剧情分支。会话值优先，非默认世界可继承同名世界变量。')}</small>
              <Drawer title={t('模板宏和变量指令')}>
                <small>
                  {t('模板用 getvar 和 getprivate 读取共享值和私有值，开启写入后可用 setvar 和 setprivate。')}
                </small>
                <code>{'{{getvar::mood}} · {{setprivate::mood::calm}}'}</code>
                <small>
                  {t('下方可执行 /setvar 或 /delvar。指定角色时在变量名前加 name="角色名"。普通对话不会执行指令。')}
                </small>
                <form
                  className="stack"
                  onSubmit={(e) => {
                    e.preventDefault()
                    run(async () => {
                      await request(`${path}/commands`, 'POST', { revision, command })
                      setCommand('')
                    }, t('变量已更新'))
                  }}
                >
                  <input
                    aria-label={t('变量指令')}
                    maxLength={4000}
                    value={command}
                    placeholder="/setvar mood calm"
                    onChange={(e) => setCommand(e.target.value)}
                  />
                  <button type="submit" disabled={!/^\/(setvar|delvar)\s+/i.test(command.trim())}>
                    {t('执行变量指令')}
                  </button>
                </form>
              </Drawer>
            </>
          )}
        </>
      )}
    </fieldset>
  )
}
