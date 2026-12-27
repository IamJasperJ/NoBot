import {
  faAddressBook,
  faAddressCard,
  faAsterisk,
  faBars,
  faBookmark,
  faBookOpen,
  faCodeBranch,
  faCopy,
  faEllipsis,
  faEye,
  faEyeSlash,
  faFlag,
  faGear,
  faHashtag,
  faList,
  faListCheck,
  faMagnifyingGlass,
  faPanorama,
  faRepeat,
  faRotateLeft,
  faScissors,
  faSquarePollHorizontal,
  faTrashCan,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { Fragment, lazy, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import type { Operation } from '../../../shared/generation.ts'
import { removalLimit } from '../../../shared/removal.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import { AsyncSection } from '../AsyncSection.tsx'
import { type Chat, chatPath, type PanelProps, request } from '../api.ts'
import type { Appearance } from '../appearance.tsx'
import { type Catalog, describe, useBindingPending } from '../connections/catalog.ts'
import { generationBusy } from '../frontend-events.ts'
import { useT } from '../i18n.ts'
import { ActionContent, type ActionPanel } from '../plugins/Action.tsx'
import { useRun } from '../run.ts'
import { ActionList } from './ActionList.tsx'
import type { ChatDialogState } from './ChatDialog.tsx'
import { Composer } from './Composer.tsx'
import { type Draft, useDraftBuffer } from './drafts.ts'
import { GenerationFailure } from './GenerationFailure.tsx'
import { History } from './History.tsx'
import { useImageUpload } from './Images.tsx'
import { isReply, Message, MessageRow, useSwipes } from './Message.tsx'
import type { Reveal } from './MessageWindow.tsx'
import { ModelPicker } from './ModelPicker.tsx'
import { type MessageRemoval, useRemoval } from './removal.ts'
import { Sheet } from './Sheet.tsx'
import { useChatPlugins } from './useChatPlugins.tsx'
import './chat.css'

const ChatDialog = lazy(() => import('./ChatDialog.tsx'))

type Props = PanelProps & {
  chat: Chat
  landing?: { messageId: number; revision: number }
  consumed: () => void
  background: (url?: string) => void
  hasBackground: boolean
  catalog?: Catalog
  effectiveModel?: string
  disconnected?: boolean
  setBusy: (busy: boolean) => void
  inactive: boolean
  refreshChat: () => Promise<void>
  reading: boolean
  focus: () => void
  preferences: Appearance
}

export default function ChatView({
  chat,
  disconnected,
  effectiveModel,
  catalog,
  app,
  background,
  hasBackground,
  landing,
  consumed,
  world,
  preferences,
  reading,
  focus,
  open,
  select,
  setBusy,
  inactive,
  refreshChat,
  onError,
  notify,
}: Props) {
  const t = useT()
  const { id, leaf, revision } = chat.cursor
  const path = chatPath(chat)
  const allow = world.rules.allowBranches
  const last = chat.messages.at(-1)
  const previous = chat.messages.at(-2)
  const player = chat.members.find((m) => m.controller === 'human')
  const actors = chat.members.filter((m) => m.controller === 'ai')
  const { buffer, mode, images } = useDraftBuffer(id)
  const [outgoing, setOutgoing] = useState<{ draft: Draft; parent: number | null; createdAt: number }>()
  const enabled = actors.filter((m) => !m.muted).length
  const [modal, setModal] = useState<ChatDialogState | ActionPanel | null>(null)
  const [editing, edit] = useState<number>()
  const [back, remember] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const remove = useRemoval()
  const [selection, selectMessages] = useState<{ revision: number; ids: Set<number> }>()
  const picked = selection?.revision === revision ? selection.ids : undefined
  const [removed, clearMessages] = useState<Set<number>>()
  const [branch, reset] = useState(0)
  const [editedLine, revise] = useState<Pick<VisibleMessage, 'id'>>()
  const field = useRef<HTMLTextAreaElement>(null)
  const box = useRef<HTMLElement>(null)
  const swipes = useSwipes(chat, allow)
  const update = buffer.write
  const run = useRun({
    chat,
    buffer,
    onError,
    onSettled(saved) {
      buffer.settle(saved)
      setOutgoing(undefined)
    },
    onDraft(kind, body, revision) {
      setModal(
        kind === 'impersonate'
          ? { kind: 'suggestion', text: body }
          : { kind: 'summary', draft: { text: body, revision } },
      )
    },
  })
  const upload = useImageUpload({
    images,
    disabled:
      saving || run.busy || editing !== undefined || !!picked || !!modal || mode === 'comment' || mode === 'narrator',
    change: (next) => update(buffer.visible().text, mode, next),
    notify,
    onError,
  })
  useEffect(() => generationBusy(run.busy), [run.busy])
  const switching = useBindingPending()
  const busy = saving || run.busy || upload.uploading || switching
  const disabled = busy || inactive || upload.failed || editing !== undefined || !!picked
  const plugins = useChatPlugins({ chat, disabled, upload, notify, onError, setModal })
  const { pictures, close } = plugins
  useLayoutEffect(() => {
    setBusy(busy)
    return () => setBusy(false)
  }, [busy, setBusy])
  async function save(work: () => Promise<unknown>, reload = refreshChat) {
    if (busy) return
    setSaving(true)
    close()
    try {
      if ((await work()) !== false) await reload()
    } catch (error) {
      onError(error)
    } finally {
      setSaving(false)
    }
  }
  function removeMessages(target: MessageRemoval) {
    void save(async () => {
      if (!(await remove(chat.cursor, chat.options.title, target))) return false
      selectMessages(undefined)
      remember(null)
      revise(undefined)
      if (target.mode === 'messages') clearMessages(new Set(target.ids))
      else {
        clearMessages(undefined)
        reset((k) => k + 1)
      }
      notify(t('消息已删除'))
    })
  }
  function toggleMessage(mid: number) {
    const ids = new Set(picked)
    if (ids.has(mid)) ids.delete(mid)
    else ids.add(mid)
    selectMessages({ revision, ids })
  }
  function change(m: VisibleMessage, patch: Partial<Pick<VisibleMessage, 'content' | 'starred' | 'excluded'>>) {
    const data =
      patch.content !== undefined
        ? { revision, text: patch.content }
        : patch.excluded !== undefined
          ? { revision, excluded: patch.excluded }
          : patch
    return save(async () => {
      await request(`${path}/messages/${m.id}`, 'PATCH', data)
      if (!chat.messages.some((row) => row.id === m.id)) revise({ id: m.id })
      edit(undefined)
    })
  }
  function choose(target: number | { target: string; index: number }) {
    if (target === leaf) {
      close()
      return
    }
    void save(async () => {
      const next =
        typeof target === 'number'
          ? await request<Chat['cursor']>(`${path}/branches`, 'POST', { revision, id: target })
          : await request<Chat['cursor']>(`${path}/greetings`, 'POST', { revision, ...target })
      if (next.leaf !== leaf) remember(next.leaf === back ? null : (back ?? leaf))
      revise(undefined)
      reset((k) => k + 1)
    })
  }
  function generate(op: Operation, expectedModel?: string) {
    if (disabled) return
    close()
    if (op.type === 'ask') setOutgoing({ draft: buffer.submit(), parent: leaf, createdAt: Date.now() })
    void run.start(op, expectedModel)
  }
  function writeLine(draft: Draft) {
    const { text, mode, images } = draft
    void save(async () => {
      await request(`${path}/messages`, 'POST', {
        revision,
        line: { kind: mode === 'ask' ? 'player' : mode, text, images },
      })
      buffer.clear(draft)
    })
  }

  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    if (inactive) return
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'Escape'].includes(event.key)) return
    if (
      picked &&
      event.key === 'Escape' &&
      !busy &&
      !event.isComposing &&
      !event.defaultPrevented &&
      !document.querySelector('dialog[open]')
    ) {
      event.preventDefault()
      selectMessages(undefined)
      return
    }
    const input = field.current
    if (
      !input?.getClientRects().length ||
      modal ||
      event.repeat ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229
    )
      return
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
    const inDraft = event.target === input || event.target === document.body
    if (event.key === 'Escape' && run.busy && (inDraft || input.closest('.composer')?.contains(event.target as Node))) {
      event.preventDefault()
      run.stop()
      return
    }
    if (
      !inDraft ||
      disabled ||
      images?.length ||
      mode !== 'ask' ||
      buffer.visible().text ||
      !last ||
      !window.getSelection()?.isCollapsed
    )
      return
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      edit(last.id)
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const next = swipes.data?.[swipes.index + (event.key === 'ArrowLeft' ? -1 : 1)]
      if (swipes.index >= 0 && next) {
        event.preventDefault()
        choose(next.id)
      }
    }
  })
  useEffect(() => {
    document.addEventListener('keydown', shortcut)
    return () => document.removeEventListener('keydown', shortcut)
  }, [])

  const autoBlocked = !leaf
    ? t('先发送一条消息，再开始自动接话。')
    : chat.options.mode === 'manual'
      ? t('手动点名模式不能自动接话。请在会话设置中更改发言顺序。')
      : enabled < 2
        ? t('自动接话至少需要两位未静音的成员。')
        : undefined
  const status = run.syncing
    ? t('正在同步…')
    : run.stopping
      ? t('正在停止…')
      : run.reconnecting
        ? t('正在重连…')
        : run.progress?.operation.type === 'auto'
          ? `${t('自动接话')} · ${t('已完成')} ${run.progress.completedReplies ?? 0} / ${run.progress.operation.count}`
          : t('正在生成…')
  const reveal = useRef<Reveal>(null)
  function jump(mid: number) {
    if (!reveal.current?.(mid)) return false
    close()
    return true
  }
  const visit = useEffectEvent((messageId: number, expected: number) => {
    consumed()
    if (expected !== revision) {
      notify(t('搜索结果已更新，请重新搜索。'), 'warning')
      return
    }
    if (!jump(messageId)) {
      setModal({ kind: 'passage', id: messageId })
    }
  })
  useEffect(() => {
    if (landing) visit(landing.messageId, landing.revision)
  }, [landing])
  function restoreCheckpoint(id: string) {
    void save(async () => {
      const next = await request<Chat['cursor']>(`${path}/checkpoints/${id}/open`, 'POST', { revision })
      if (next.leaf !== leaf) remember(leaf)
      revise(undefined)
      reset((k) => k + 1)
    })
  }
  function versions(messageId?: number) {
    setModal({ kind: 'versions', id: messageId })
  }
  function illustration(
    message: number,
    payload: { images: string[] } | { select: string } | { remove: string },
    expected = revision,
  ) {
    return save(async () => {
      await request(`${path}/messages/${message}/illustrations`, 'POST', { revision: expected, ...payload })
      const line = chat.messages.find((m) => m.id === message)
      if (!line) revise({ id: message })
      if ('remove' in payload) notify(t('已移除消息配图'))
    })
  }
  function more(item: VisibleMessage, model?: string) {
    const { info } = item
    return (
      <ActionList
        inline
        label={t('消息操作')}
        icon={faEllipsis}
        hint={info ? `${model} · ${t('输入')} ${info.input} · ${t('输出')} ${info.output}` : undefined}
        actions={() => [
          item.kind !== 'comment' && {
            label: item.excluded ? t('恢复上下文') : t('从上下文排除'),
            icon: item.excluded ? faEyeSlash : faEye,
            disabled,
            run: () => void change(item, { excluded: !item.excluded }),
          },
          item.role === 'assistant' &&
            !!item.info &&
            !item.excluded && {
              label: t('查看生成详情'),
              icon: faSquarePollHorizontal,
              run: () => setModal({ kind: 'report', source: { messageId: item.id } }),
            },
          allow &&
            isReply(item) &&
            item.id !== leaf && {
              label: t('查看备选'),
              icon: faList,
              disabled,
              run: () => versions(item.id),
            },
          allow &&
            isReply(item) &&
            !item.excluded &&
            item.parentId !== null &&
            item.id !== leaf && {
              label: t('从此处重新生成'),
              icon: faRepeat,
              disabled,
              run: () => generate({ type: 'retry', id: item.id, mode: 'regenerate' }),
            },
          {
            label: item.starred ? t('取消收藏') : t('收藏消息'),
            icon: faBookmark,
            disabled,
            run: () => void change(item, { starred: !item.starred }),
          },
          allow && {
            label: t('在此设置检查点'),
            icon: faFlag,
            disabled,
            run: () => setModal({ kind: 'checkpoints', id: item.id }),
          },
          allow && {
            label: t('从这里另开会话'),
            icon: faCodeBranch,
            disabled,
            run: () => setModal({ kind: 'fork', id: item.id, revision }),
          },
          !!item.content && {
            label: t('复制正文'),
            icon: faCopy,
            run: () => {
              if (navigator.clipboard)
                void navigator.clipboard
                  .writeText(item.content)
                  .then(() => notify(t('已复制')))
                  .catch(onError)
              else notify(t('此浏览器无法访问剪贴板。'), 'warning')
            },
          },
          ...(!item.excluded && item.kind !== 'comment' ? plugins.actions(item) : []),
          item.id === leaf &&
            isReply(item) &&
            previous?.kind === 'dialogue' &&
            previous.role === 'user' &&
            item.parentId === previous.id && {
              label: t('撤回本轮问答'),
              icon: faRotateLeft,
              disabled,
              run: () => removeMessages({ mode: 'turn', id: item.id, question: previous.id }),
            },
          {
            label: t('删除此消息'),
            icon: faTrashCan,
            disabled,
            run: () => removeMessages({ mode: 'messages', ids: [item.id] }),
          },
          {
            label: t('从此处删除后续剧情'),
            icon: faScissors,
            disabled,
            run: () => removeMessages({ mode: 'subtree', id: item.id }),
          },
        ]}
      />
    )
  }
  const retry =
    allow && last && isReply(last) && last.parentId !== null && !last.excluded
      ? (mode: 'swipe' | 'regenerate') => generate({ type: 'retry', id: last.id, mode })
      : undefined
  const visibleTurn = !run.draftOnly && (!outgoing || outgoing.parent === leaf)
  const { failure, replay } = run
  return (
    <main className="reading" inert={inactive} {...upload.events}>
      {back !== null && (
        <button type="button" disabled={disabled} onClick={() => choose(back)}>
          {t('回到刚才的剧情')}
        </button>
      )}
      <History
        key={branch}
        reveal={reveal}
        editing={editing}
        chat={chat}
        media={pictures.data}
        before={pictures.render(null)}
        editedLine={editedLine}
        removed={removed}
        box={box}
        follow={preferences.follow}
        outgoing={
          outgoing &&
          visibleTurn && (
            <MessageRow
              outgoing
              name={player?.data.name ?? t('我')}
              image={player?.data.avatar}
              createdAt={outgoing.createdAt}
              content={outgoing.draft.text}
              images={outgoing.draft.images}
            />
          )
        }
        retryId={run.retryId}
        stream={visibleTurn && preferences.stream ? run.stream : undefined}
        drafts={visibleTurn && (preferences.stream || run.unsynced) ? run.progress?.drafts : undefined}
        status={run.busy && !run.unsynced ? status : undefined}
        onError={onError}
        row={(item, replacement, stream) => {
          const current = item.id === leaf
          const model = item.info ? describe(catalog, item.info.model, t('连接不可用')) : undefined
          return (
            <Fragment key={item.id}>
              <Message
                generated={pictures.render(item.id, true)}
                insert={(choice) => {
                  const { text } = buffer.visible()
                  const value = text ? `${text}\n${choice}` : choice
                  if (value.length > 40000) return notify(t('请缩短输入内容。'), 'warning')
                  update(value, mode)
                  field.current?.focus()
                }}
                chat={chat}
                line={item}
                model={model}
                stream={stream}
                replacement={replacement}
                busy={busy || (editing !== undefined && editing !== item.id)}
                selection={
                  picked && {
                    checked: picked.has(item.id),
                    disabled: busy || (picked.size >= removalLimit && !picked.has(item.id)),
                    toggle: () => toggleMessage(item.id),
                  }
                }
                editing={editing === item.id}
                edit={(on) => edit(on ? item.id : undefined)}
                more={more(item, model)}
                illustrate={(url) => void illustration(item.id, { select: url })}
                removeIllustration={(url) => void illustration(item.id, { remove: url })}
                background={background}
                save={(value) => {
                  if (!value.trim() && !(item.role === 'user' && item.images?.length))
                    notify(t('消息不能为空。'), 'warning')
                  else void change(item, { content: value.trim() })
                }}
                swipes={!outgoing && current && allow && isReply(item) ? swipes : undefined}
                choose={choose}
                versions={() => versions(item.id)}
                retry={current && retry ? () => retry('swipe') : undefined}
              />
              {pictures.render(item.id)}
            </Fragment>
          )
        }}
      />
      {pictures.error && <small role="alert">{pictures.error.message}</small>}
      {run.unsynced && (
        <div role="alert" className="sync-notice">
          <span>
            {run.progress?.saved ? t('回复已保存，暂时无法同步。') : t('暂时无法同步会话。')} {run.unsynced.error}
          </span>
          <button type="button" onClick={run.unsynced.resume}>
            {t('重新同步')}
          </button>
        </div>
      )}
      {failure && !picked && (
        <GenerationFailure
          key={failure.id}
          failure={failure}
          inspect={() => setModal({ kind: 'report', source: { runId: failure.id } })}
          catalog={catalog}
          dismiss={run.dismissFailure}
          retry={
            replay && !disconnected && failure.model === effectiveModel
              ? () => generate(replay, failure.model)
              : undefined
          }
          disabled={disabled || !!modal}
        />
      )}
      {picked && (
        <div className="composer spread removal-bar">
          <button type="button" disabled={busy} onClick={() => selectMessages(undefined)}>
            {t('取消')}
          </button>
          <span aria-live="polite">
            {t('已选择')} {picked.size} / {removalLimit}
          </span>
          <button
            className="danger"
            type="button"
            disabled={busy || !picked.size}
            onClick={() => removeMessages({ mode: 'messages', ids: [...picked] })}
          >
            {t('删除所选')}
          </button>
        </div>
      )}
      <Composer
        modelPicker={
          !picked &&
          !reading &&
          catalog &&
          effectiveModel && (
            <ModelPicker
              catalog={catalog}
              chat={chat}
              model={effectiveModel}
              defaultModel={app.settings.model ?? catalog.defaultModel}
              disabled={disabled}
              onError={onError}
              configure={() => open('link')}
              done={() => field.current?.focus()}
            />
          )
        }
        buffer={buffer}
        field={field}
        chat={chat}
        preferences={preferences}
        hidden={!!picked}
        reading={reading}
        disconnected={disconnected}
        busy={busy}
        disabled={disabled}
        running={run.busy && !run.unsynced}
        stopping={run.stopping || run.syncing}
        status={status}
        generate={generate}
        stop={run.stop}
        focus={focus}
        open={(kind) => setModal({ kind })}
        writeLine={writeLine}
        onCommand={(name, input) => {
          if (plugins.onCommand(name, input)) return true
          if (!/^[a-z][\w.-]*$/i.test(name)) return false
          setModal({ kind: 'commands', source: buffer.current() })
          return true
        }}
        menu={
          <ActionList
            label={t('会话菜单')}
            icon={faBars}
            title={chat.options.title}
            hint={t('草稿为空时，用左右键切换备选，上键编辑末条，Esc 停止生成。')}
            actions={() => [
              { label: t('搜索与收藏'), icon: faMagnifyingGlass, run: () => setModal({ kind: 'search' }) },
              {
                label: t('剧情摘要'),
                icon: faBookOpen,
                disabled: disabled || !leaf,
                run: () => setModal({ kind: 'summary' }),
              },
              hasBackground && { label: t('恢复默认背景'), icon: faPanorama, run: () => background() },
              allow && {
                label: t('剧情检查点'),
                icon: faFlag,
                disabled,
                run: () => setModal({ kind: 'checkpoints' }),
              },
              allow &&
                leaf !== null && {
                  label: t('剧情分支'),
                  icon: faCodeBranch,
                  disabled,
                  run: () => versions(),
                },
              allow &&
                actors.length > 0 && {
                  label: t('切换开场白'),
                  icon: faBookOpen,
                  disabled,
                  run: () => setModal({ kind: 'greetings' }),
                },
              leaf !== null && {
                label: t('批量选择消息'),
                icon: faListCheck,
                disabled,
                run: () => selectMessages({ revision, ids: new Set() }),
              },
              { label: t('正则规则'), icon: faAsterisk, run: () => open('regex') },
              { label: t('会话变量'), icon: faHashtag, run: () => open('variables') },
              { label: t('历史会话'), icon: faAddressBook, separator: true, run: () => open('chats') },
              { label: t('角色管理'), icon: faAddressCard, run: () => open('cast') },
              { label: t('用户设置'), icon: faGear, run: () => open('prefs') },
              {
                label: t('退出对话'),
                icon: faXmark,
                disabled,
                run: () => void select(chat.cursor.worldId, null).catch(onError),
              },
              retry && {
                label: t('重新生成'),
                icon: faRepeat,
                separator: true,
                disabled,
                run: () => retry('regenerate'),
              },
              ...plugins.menu,
            ]}
          />
        }
        tray={upload.tray}
        attachments={plugins.attachments}
      />
      {modal && 'action' in modal && (
        <Sheet
          title={modal.action.input?.images ? modal.action.label : `${modal.action.label} · ${modal.plugin.name}`}
          close={close}
          wide={!!modal.action.input || !!modal.result}
        >
          <ActionContent
            panel={modal}
            path={path}
            actors={actors.map((a) => ({ id: a.id, name: a.data.name }))}
            submit={(value, options) => plugins.invoke(modal, value, options)}
            cancel={() => plugins.cancel(modal)}
            refine={() => setModal({ ...modal, result: undefined })}
            background={background}
            attach={(urls) => {
              if (modal.messageId) void illustration(modal.messageId, { images: urls }, modal.revision)
            }}
            save={(urls) =>
              void save(() =>
                request(`${path}/messages`, 'POST', {
                  revision: modal.revision,
                  line: { kind: 'comment', text: urls.map((url) => `![](${url})`).join('\n') },
                }),
              )
            }
          />
        </Sheet>
      )}
      {modal && 'kind' in modal && (
        <AsyncSection
          message={t('聊天工具加载失败。')}
          loading={
            <Sheet title={t('加载中…')} close={close}>
              <progress />
            </Sheet>
          }
        >
          <ChatDialog
            key={modal.kind}
            view={modal}
            chat={chat}
            allowBranches={allow}
            autoBlocked={autoBlocked}
            busy={busy}
            buffer={buffer}
            generate={generate}
            follow={run.followCommand}
            refresh={refreshChat}
            invalidateHistory={() => reset((k) => k + 1)}
            choose={choose}
            jump={jump}
            restore={restoreCheckpoint}
            notify={notify}
            onError={onError}
            close={close}
          />
        </AsyncSection>
      )}
    </main>
  )
}
