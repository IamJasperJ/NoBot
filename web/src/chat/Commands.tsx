import { faArrowDown, faArrowUp, faPlus, faTrashCan } from '@fortawesome/free-solid-svg-icons'
import { useEffect, useRef, useState } from 'react'
import { commandRun, type Operation } from '../../../shared/generation.ts'
import type { QuickReply } from '../../../src/play/schema.ts'
import { type Chat, chatPath, request, sendRequest, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import type { Draft, DraftBuffer } from './drafts.ts'
import type { DialogTask } from './StoryTools.tsx'
import './commands.css'

// Help is descriptive only. The service resolves macros, participant names and effects.
const examples = [
  ['/ask', '提问，可用 name= 指定角色'],
  ['/send', '只写入玩家台词'],
  ['/sendas', '写入指定角色的台词'],
  ['/sys', '写入旁白'],
  ['/narrator', '写入旁白'],
  ['/comment', '写入私密批注'],
  ['/trigger', '让角色接话，可用角色名或从 0 开始的序号'],
  ['/continue', '续写最后一条回复'],
  ['/regenerate', '重新生成，可追加消息编号'],
  ['/auto', '自动接话，指定 1 到 8 条'],
  ['/impersonate', '代拟我的台词'],
  ['/summarize', '生成摘要草稿'],
  ['/hide', '隐藏楼层或范围，如 0-2，可用 name= 筛选'],
  ['/unhide', '恢复楼层或范围，如 0-2，可用 name= 筛选'],
  ['/checkpoint', '以指定名称创建检查点'],
  ['/setvar', '设置变量，填写变量名和值'],
  ['/delvar', '删除指定变量'],
] as const
const branchCommands = new Set(['/checkpoint', '/regenerate'])
type Choice = 'command' | 'quick' | 'edit'
type Props = {
  notify: (message: string) => void
  task: DialogTask
  invalidateHistory: () => void
  chat: Chat
  allowBranches: boolean
  source?: Draft
  buffer: DraftBuffer
  generate: (op: Operation, source?: Draft) => void
  close: () => void
  refresh: () => Promise<void>
  literal: () => void
}
export function Commands({
  notify,
  task,
  invalidateHistory,
  chat,
  allowBranches,
  source,
  buffer,
  generate,
  close,
  refresh,
  literal,
}: Props) {
  const t = useT()
  const confirm = useConfirm()
  const saved = chat.options.quickReplies
  const [revision] = useState(chat.cursor.revision)
  const [tab, view] = useState<Choice>(source || !saved.length ? 'command' : 'quick')
  const [query, type] = useState(source?.text ?? '')
  const [picked, select] = useState(saved[0]?.label ?? '')
  const [input, fill] = useState('')
  const [replies, set] = useState<QuickReply[]>(saved)
  const path = chatPath(chat)
  const programs = useData<{ name: string; example?: string }[]>(tab === 'command' ? `${path}/commands` : null)
  const resolving = useRef<AbortController | null>(null)
  useEffect(() => () => resolving.current?.abort(), [path])
  const { pending, submit, problem } = task
  const stale = chat.cursor.revision !== revision
  const choice = saved.find((item) => item.label === picked)
  const normalized = replies.map((item) => ({ label: item.label.trim(), text: item.text.trim() }))
  const duplicate = new Set(normalized.map((item) => item.label)).size < replies.length
  function patch(index: number, change: Partial<QuickReply>) {
    set(replies.map((item, i) => (i === index ? { ...item, ...change } : item)))
  }
  function move(from: number, to: number) {
    const next = replies.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    set(next)
  }
  function save() {
    submit(async () => {
      await request(path, 'PATCH', { revision, options: { quickReplies: normalized } })
      await refresh()
      close()
    })
  }
  function execute() {
    const payload = tab === 'quick' ? { quickReply: picked, input } : { command: query }
    const original = source && tab === 'command' && query === source.text ? source : undefined
    submit(async () => {
      const controller = new AbortController()
      resolving.current = controller
      const response = await sendRequest(`${path}/commands`, 'POST', { revision, ...payload }, controller.signal)
      const result = await response.json()
      controller.signal.throwIfAborted()
      if (result.type === 'run') {
        const intent = commandRun.parse(result)
        if (intent.chatId !== chat.cursor.id || intent.worldId !== chat.cursor.worldId || intent.revision !== revision)
          throw new Error(t('会话已变化，请复制草稿并重新打开。'))
        generate(intent.operation, original)
      } else {
        if (original) buffer.clear(original)
        await refresh()
        // Non-append commands may change visibility or variables on pages outside the current window.
        if (response.status === 200) invalidateHistory()
        if (result.type === 'completed' && result.result) notify(result.result)
      }
      close()
    })
  }
  const actor = chat.members.find((m) => m.controller === 'ai')
  function insert(command: string) {
    type(command === '/sendas' && actor ? `/sendas name="${actor.data.name}" ` : `${command} `)
  }
  return (
    <fieldset className="stack command-tools" disabled={pending}>
      <div className="row">
        {(
          [
            ['command', '输入命令'],
            ['quick', '快捷回复'],
            ['edit', '管理模板'],
          ] as const
        ).map(([value, label]) => (
          <button key={value} type="button" aria-pressed={tab === value} onClick={() => view(value)}>
            {t(label)}
          </button>
        ))}
      </div>
      {tab === 'command' && (
        <>
          <label className="field">
            {t('命令内容')}
            <textarea rows={3} maxLength={40000} value={query} onChange={(e) => type(e.target.value)} />
          </label>
          <details>
            <summary>{t('内置命令')}</summary>
            <div className="command-catalog">
              {examples
                .filter(([cmd]) => allowBranches || !branchCommands.has(cmd))
                .map(([cmd, hint]) => (
                  <button key={cmd} type="button" onClick={() => insert(cmd)}>
                    <code>{cmd}</code>
                    <span>{t(hint)}</span>
                  </button>
                ))}
            </div>
            <small>{t('楼层从 0 开始，含隐藏消息，不含私密批注。省略楼层取最后一条。按编号操作请用 id=。')}</small>
          </details>
          {programs.error && <small role="alert">{programs.error.message || t('读取失败，请重试。')}</small>}
          {!!programs.data?.length && (
            <details>
              <summary>{t('插件命令')}</summary>
              <div className="command-catalog">
                {programs.data.map(({ name, example }) => (
                  <button key={name} type="button" onClick={() => insert(`/${name}`)}>
                    <code>/{name}</code>
                    {example && <span>{example}</span>}
                  </button>
                ))}
              </div>
            </details>
          )}
          <small>{t('只有点击执行才会运行命令。普通文字将作为提问发送给模型。')}</small>
        </>
      )}
      {tab === 'quick' &&
        (choice ? (
          <div className="stack">
            <label className="field">
              {t('选择快捷回复')}
              <select value={picked} onChange={(e) => select(e.target.value)}>
                {saved.map((r) => (
                  <option key={r.label}>{r.label}</option>
                ))}
              </select>
            </label>
            <pre className="quick-source">{choice.text}</pre>
            <label className="field">
              {t('输入参数')} <code>{'{{input}}'}</code>
              <textarea value={input} rows={3} maxLength={40000} onChange={(e) => fill(e.target.value)} />
            </label>
            <small>{t('只执行所选模板。参数和模型回复不会再次作为命令执行。')}</small>
            {buffer.visible().text && (
              <button type="button" onClick={() => fill(buffer.visible().text)}>
                {t('复制当前草稿到参数')}
              </button>
            )}
          </div>
        ) : (
          <p>{t('这个会话还没有快捷回复，请先添加模板。')}</p>
        ))}
      {tab === 'edit' && (
        <>
          <small>{t('模板仅属于当前会话，可填写普通消息或单条命令。用 {{input}} 引用运行时参数。')}</small>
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
                <IconButton
                  icon={faArrowUp}
                  label={t('上移')}
                  disabled={!index}
                  onClick={() => move(index, index - 1)}
                />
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
          {duplicate && <small role="alert">{t('同一会话中的模板名不能重复。')}</small>}
          <button
            type="button"
            disabled={replies.length >= 80}
            onClick={() => set([...replies, { label: '', text: '' }])}
          >
            <Icon icon={faPlus} size={13} />
            {t('添加快捷回复')}
          </button>
        </>
      )}
      {problem}
      {stale && <small role="alert">{t('会话已变化，请复制草稿并重新打开。')}</small>}
      <div className="row">
        {source && tab === 'command' && (
          <button type="button" disabled={stale || source !== buffer.current()} onClick={literal}>
            {t('按原文发送')}
          </button>
        )}
        {tab === 'edit' ? (
          <button
            type="button"
            className="primary"
            disabled={stale || duplicate || normalized.some((item) => !item.label || !item.text)}
            onClick={save}
          >
            {t('保存快捷回复')}
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={stale || (tab === 'command' ? !query.trim() : !choice)}
            onClick={execute}
          >
            {t(tab === 'quick' ? '执行快捷回复' : '执行命令')}
          </button>
        )}
      </div>
    </fieldset>
  )
}
