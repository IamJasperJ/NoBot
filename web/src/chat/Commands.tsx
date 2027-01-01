import { useEffect, useRef, useState } from 'react'
import { commandRun, type Operation } from '../../../shared/generation.ts'
import type { QuickReply } from '../../../src/play/schema.ts'
import { type Chat, chatPath, request, sendRequest, useData } from '../api.ts'
import { useT } from '../i18n.ts'
import type { Draft, DraftBuffer } from './drafts.ts'
import { PromptInjections } from './PromptInjections.tsx'
import { QuickReplySets } from './QuickReplySets.tsx'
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
  ['/draft', '结合当前对话生成草稿，不写入聊天'],
  ['/hide', '隐藏楼层或范围，如 0-2，可用 name= 筛选'],
  ['/unhide', '恢复楼层或范围，如 0-2，可用 name= 筛选'],
  ['/checkpoint', '以指定名称创建检查点'],
  ['/setvar', '设置变量，填写变量名和值'],
  ['/delvar', '删除指定变量'],
] as const
const branchCommands = new Set(['/checkpoint', '/regenerate'])
type Choice = 'injections' | 'command' | 'quick' | 'edit'
export type CommandAction = { key: string; label: string; run: () => void; disabled: boolean }
type Props = {
  pluginActions: CommandAction[]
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
  pluginActions,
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
  const saved = chat.options.quickReplies
  const [revision] = useState(chat.cursor.revision)
  const [tab, view] = useState<Choice>(source || !saved.length ? 'command' : 'quick')
  const [query, type] = useState(source?.text ?? '')
  const [filter, search] = useState('')
  const term = filter.trim().toLowerCase()
  const [picked, select] = useState(saved[0]?.label ?? '')
  const [input, fill] = useState('')
  const path = chatPath(chat)
  const programs = useData<{ name: string; example?: string }[]>(tab === 'command' || term ? `${path}/commands` : null)
  const resolving = useRef<AbortController | null>(null)
  useEffect(() => () => resolving.current?.abort(), [path])
  const { pending, submit, problem } = task
  const stale = chat.cursor.revision !== revision
  const choice = saved.find((item) => item.label === picked)
  function save(normalized: QuickReply[]) {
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
  function results() {
    const matches = (...parts: (string | undefined)[]) => parts.some((p) => p?.toLowerCase().includes(term))
    const commands = [
      ...examples
        .filter(([cmd]) => allowBranches || !branchCommands.has(cmd))
        .map(([command, hint]) => ({ command, hint: t(hint) })),
      ...(programs.data ?? []).map((p) => ({ command: `/${p.name}`, hint: p.example })),
    ]
    const items = [
      ...commands
        .filter((c) => matches(c.command, c.hint))
        .map((c) => ({
          key: `command/${c.command}`,
          label: [c.command, c.hint].join(' · '),
          run: () => {
            view('command')
            insert(c.command)
          },
        })),
      ...saved
        .filter((r) => matches(r.label, r.text))
        .map((r) => ({
          key: `quick/${r.label}`,
          label: r.label,
          run: () => {
            view('quick')
            select(r.label)
          },
        })),
      ...pluginActions
        .filter((a) => !a.disabled && matches(a.label))
        .map((a) => ({ ...a, label: `${t('插件动作')} · ${a.label}` })),
    ]
    return (
      <div className="command-catalog">
        {!items.length && <small>{t('没有匹配的操作')}</small>}
        {items.map((item) => (
          <button
            type="button"
            key={item.key}
            disabled={stale}
            onClick={() => {
              search('')
              item.run()
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    )
  }
  return (
    <fieldset className="stack command-tools" disabled={pending}>
      <input
        type="search"
        aria-label={t('搜索命令、快捷回复和插件动作')}
        placeholder={t('搜索命令、快捷回复和插件动作')}
        value={filter}
        onChange={(e) => search(e.target.value)}
      />
      {term && results()}
      <div className="row">
        {(
          [
            ['command', '输入命令'],
            ['quick', '快捷回复'],
            ['edit', '管理模板'],
            ['injections', '会话注入'],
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
      {tab === 'injections' && (
        <PromptInjections
          path={`${path}/injections`}
          revision={revision}
          stale={stale}
          task={task}
          done={async () => {
            await refresh()
            close()
          }}
        />
      )}
      <QuickReplySets active={tab === 'edit'} saved={saved} stale={stale} task={task} onSave={save} notify={notify} />
      {problem}
      {stale && <small role="alert">{t('会话已变化，请复制草稿并重新打开。')}</small>}
      <div className="row">
        {source && tab === 'command' && (
          <button type="button" disabled={stale || source !== buffer.current()} onClick={literal}>
            {t('按原文发送')}
          </button>
        )}
        {(tab === 'quick' || tab === 'command') && (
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
