import type { Operation } from '../../../shared/generation.ts'
import { type Chat, chatPath, type PanelProps, request } from '../api.ts'
import { useT } from '../i18n.ts'
import { Checkpoints, SearchPassage } from './Checkpoints.tsx'
import { type CommandAction, Commands } from './Commands.tsx'
import type { Draft, DraftBuffer } from './drafts.ts'
import { Greetings, Preview, Search, Versions } from './Inspect.tsx'
import { type ReportSource, Reports } from './Reports.tsx'
import { Sheet } from './Sheet.tsx'
import { Impersonate, type SummaryDraft, SummaryEditor, useDialogTask, WriteCharacter } from './StoryTools.tsx'

export type ChatDialogState =
  | { kind: 'report'; source: ReportSource }
  | { kind: 'checkpoints' | 'versions'; id?: number }
  | { kind: 'passage'; id: number }
  | { kind: 'fork'; id: number; revision: number; alternativeId?: number }
  | { kind: 'summary'; draft?: SummaryDraft }
  | { kind: 'commands'; source?: Draft }
  | { kind: 'suggestion'; text: string; quiet?: boolean }
  | { kind: 'auto' | 'as' | 'hint' | 'preview' | 'search' | 'greetings' }

type Props = Pick<PanelProps, 'onError' | 'notify' | 'busy'> & {
  view: ChatDialogState
  pluginActions: CommandAction[]
  chat: Chat
  buffer: DraftBuffer
  allowBranches: boolean
  autoBlocked?: string
  close: () => void
  generate: (op: Operation) => void
  generateCommand: (op: Operation, source?: Draft) => void
  refresh: () => Promise<void>
  invalidateHistory: () => void
  choose: (next: number | { target: string; index: number }) => void
  forkAlternative: (anchor: number, choice: number) => void
  restore: (id: string) => void
  jump: (id: number) => boolean
}

function AutoReplies({ blocked, start, delay }: { blocked?: string; start: (op: Operation) => void; delay?: number }) {
  const t = useT()
  if (blocked) return <p>{blocked}</p>
  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        start({ type: 'auto', count: Number(data.get('count')), delaySeconds: Number(data.get('delaySeconds')) })
      }}
    >
      <label className="field">
        {t('回复条数')}
        <input type="number" name="count" required min={1} max={8} step={1} defaultValue={3} />
      </label>
      <label className="field">
        {t('回复间隔（秒）')}
        <input type="number" name="delaySeconds" required min={1} max={999} step={1} defaultValue={delay ?? 5} />
      </label>
      <small>{t('首条立即生成，不发送草稿。每次最多 8 条，停止后保留已完成的回复。')}</small>
      <button className="primary" type="submit">
        {t('开始自动接话')}
      </button>
    </form>
  )
}

export default function ChatDialog(props: Props) {
  const { view, chat, buffer, busy, allowBranches, generate, refresh, close, choose } = props
  const t = useT()
  const task = useDialogTask()
  const actions = { chat, close, refresh, task }
  function sheet(title: string, body: React.ReactNode) {
    return (
      <Sheet title={title} locked={task.pending} close={close}>
        {body}
      </Sheet>
    )
  }
  switch (view.kind) {
    case 'auto':
      return sheet(
        t('自动接话'),
        <AutoReplies blocked={props.autoBlocked} start={generate} delay={chat.options.groupGeneration?.autoDelay} />,
      )
    case 'report':
      return sheet(t('查看生成详情'), <Reports chat={chat} source={view.source} />)
    case 'checkpoints':
      return sheet(
        t('剧情检查点'),
        <Checkpoints
          chat={chat}
          messageId={view.id}
          refresh={refresh}
          notify={props.notify}
          onError={props.onError}
          restore={props.restore}
          close={close}
        />,
      )
    case 'passage':
      return sheet(
        t('匹配消息及上下文'),
        <>
          <SearchPassage chat={chat} id={view.id} />
          <button type="button" onClick={close}>
            {t('回到最新')}
          </button>
        </>,
      )
    case 'search':
      return sheet(t('搜索与收藏'), <Search chat={chat} jump={props.jump} />)
    case 'preview':
      return sheet(
        t('预览提示词'),
        <Preview
          key={chat.cursor.revision}
          chat={chat}
          allowBranches={allowBranches}
          text={buffer.visible().text}
          images={buffer.visible().images}
          files={buffer.visible().files}
        />,
      )
    case 'fork':
      return sheet(
        t('从这里另开会话'),
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            const title = String(new FormData(e.currentTarget).get('title')).trim() || undefined
            task.submit(async () => {
              await request(`${chatPath(chat)}/fork`, 'POST', {
                revision: view.revision,
                messageId: view.id,
                alternativeId: view.alternativeId,
                title,
              })
              await refresh()
              close()
            })
          }}
        >
          <small>
            {view.alternativeId
              ? t('新会话以此备选结尾，原会话保持当前剧情。')
              : t('复制到所选消息为止的当前剧情，原会话保留。')}{' '}
            #{view.alternativeId ?? view.id}
          </small>
          <label className="field">
            {t('新会话标题')}
            <input name="title" maxLength={120} placeholder={t('留空自动命名')} />
          </label>
          {task.problem}
          <button type="submit" className="primary" disabled={task.pending || busy}>
            {t('创建独立会话')}
          </button>
        </form>,
      )
    case 'summary':
      return sheet(t('剧情摘要'), <SummaryEditor {...actions} draft={view.draft} generate={generate} busy={busy} />)
    case 'hint':
      return sheet(t('代拟我的台词'), <Impersonate generate={generate} />)
    case 'as':
      return sheet(t('以角色身份写入'), <WriteCharacter {...actions} buffer={buffer} />)
    case 'commands':
      return sheet(
        t('命令与快捷回复'),
        <Commands
          pluginActions={props.pluginActions}
          {...actions}
          allowBranches={allowBranches}
          source={view.source}
          buffer={buffer}
          notify={props.notify}
          generate={props.generateCommand}
          invalidateHistory={props.invalidateHistory}
          literal={() => generate({ type: 'ask', text: buffer.visible().text })}
        />,
      )
    case 'suggestion':
      return sheet(
        t(view.quiet ? '生成草稿' : '代拟我的台词'),
        <>
          <p>{view.text}</p>
          <button
            type="button"
            onClick={() => {
              buffer.write(view.text)
              close()
            }}
          >
            {t(view.quiet ? '放入输入框' : '使用代写结果')}
          </button>
        </>,
      )
    case 'greetings':
      return sheet(t('切换开场白'), <Greetings key={chat.cursor.revision} chat={chat} choose={choose} />)
    case 'versions':
      return sheet(
        t(view.id ? '回复备选' : '剧情分支'),
        <Versions
          key={chat.cursor.revision}
          chat={chat}
          id={view.id}
          choose={(target) => (target === view.id ? close() : choose(target))}
          fork={props.forkAlternative}
        />,
      )
  }
}
