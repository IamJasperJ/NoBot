import { Fragment, lazy, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import type { Activity } from '../../../shared/activity.ts'
import type { Operation } from '../../../shared/generation.ts'
import { removalLimit } from '../../../shared/removal.ts'
import { AsyncSection } from '../AsyncSection.tsx'
import { type Chat, chatPath, type PanelProps, request, useData } from '../api.ts'
import type { Appearance } from '../appearance.ts'
import { type Catalog, describe, useBindingPending } from '../connections/catalog.ts'
import { generationBusy } from '../frontend-events.ts'
import { useT } from '../i18n.ts'
import { ActionContent, type ActionPanel } from '../plugins/Action.tsx'
import { useRun } from '../run.ts'
import type { ChatDialogState } from './ChatDialog.tsx'
import { Composer } from './Composer.tsx'
import { type Draft, useDraftBuffer } from './drafts.ts'
import { GenerationFailure } from './GenerationFailure.tsx'
import { History } from './History.tsx'
import { ImageGallery } from './ImageGallery.tsx'
import { useImageUpload } from './Images.tsx'
import { Message, MessageRow } from './Message.tsx'
import { EditConflict } from './MessageEdit.tsx'
import type { Reveal } from './MessageWindow.tsx'
import { ModelPicker } from './ModelPicker.tsx'
import { useMessageTags } from './Prose.tsx'
import { observeDock } from './reading-position.ts'
import { canRetry, isReply, useReplyOptions, useSwipes } from './replies.ts'
import { Sheet } from './Sheet.tsx'
import { Attachments, useTextFiles } from './TextFiles.tsx'
import { useChatMenus } from './useChatMenus.tsx'
import { useChatPlugins } from './useChatPlugins.tsx'
import { type TimelineWrite, useTimeline } from './useTimeline.ts'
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
  const tagsFor = useMessageTags(chat)
  const replies = useReplyOptions(chat)
  const { last, actors, player, autoBlocked } = replies
  const { buffer, mode, images, files } = useDraftBuffer(id)
  const documents = useTextFiles(buffer, files, notify)
  const [outgoing, setOutgoing] = useState<{ draft: Draft; parent: number | null; createdAt: number }>()
  const [modal, setModal] = useState<ChatDialogState | ActionPanel | null>(null)
  const [saving, setSaving] = useState(false)
  const timeline = useTimeline(chat, buffer, save, notify)
  const { editing, conflict, edit, picked, cancelSelection, choose, back, illustration, removeMessages } = timeline
  const field = useRef<HTMLTextAreaElement>(null)
  const swipes = useSwipes(chat, allow)
  const update = buffer.write
  const run = useRun({
    chat,
    autoSwipe: allow && !chat.group && !replies.group ? preferences.autoSwipe : undefined,
    buffer,
    onError,
    onSettled(saved) {
      buffer.settle(saved)
      setOutgoing(undefined)
    },
    onDraft(kind, body, revision) {
      setModal(
        kind === 'impersonate' || kind === 'quiet'
          ? { kind: 'suggestion', text: body, quiet: kind === 'quiet' }
          : { kind: 'summary', draft: { text: body, revision } },
      )
    },
  })
  const upload = useImageUpload({
    images,
    disabled:
      saving || run.busy || editing !== undefined || !!picked || !!modal || mode === 'comment' || mode === 'narrator',
    buffer,
    notify,
    onError,
  })
  useEffect(() => generationBusy(run.busy), [run.busy])
  const switching = useBindingPending()
  const activity = useData<Activity[]>('/activity')
  const privateTask = activity.data?.find((item) => item.kind === 'draft' && item.chatId === id)
  // A panel must be able to save its own draft immediately after the server releases the chat.
  const foreground = saving || run.busy || upload.uploading || documents.reading || switching
  const busy = !!privateTask || foreground
  const disabled = busy || inactive || upload.failed || editing !== undefined || !!picked
  const plugins = useChatPlugins({
    chat,
    actors,
    disabled,
    upload,
    notify,
    onError,
    setModal,
    buffer,
    background,
    refreshChat,
  })
  const { pictures, close, recognizing } = plugins
  const stop = () => {
    if (recognizing) close()
    else if (privateTask)
      void request(`/activity/${privateTask.id}`, 'DELETE')
        .then(() => activity.refetch())
        .catch(onError)
    else run.stop()
  }
  useLayoutEffect(() => {
    setBusy(foreground || recognizing)
    return () => setBusy(false)
  }, [foreground, recognizing, setBusy])
  async function save(work: TimelineWrite) {
    if (busy) return
    setSaving(true)
    close()
    try {
      if ((await work()) !== false) await refreshChat()
    } catch (error) {
      onError(error)
    } finally {
      setSaving(false)
    }
  }
  function generate(op: Operation, expectedModel?: string, command?: { source?: Draft }) {
    if (disabled) return
    close()
    if (op.type === 'ask') {
      const draft: Draft = command
        ? { mode: 'ask', text: op.text, images: op.images, files: op.files }
        : buffer.submit()
      setOutgoing({ draft, parent: leaf, createdAt: Date.now() })
    }
    void run.start(op, expectedModel, command)
  }
  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    if (inactive || modal || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'Escape'].includes(event.key)) return
    if (picked && event.key === 'Escape' && !busy && !document.querySelector('dialog[open]')) {
      event.preventDefault()
      cancelSelection()
      return
    }
    const input = field.current
    if (event.repeat || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
    if (!input?.getClientRects().length) return
    const inDraft = event.target === input || event.target === document.body
    if (
      event.key === 'Escape' &&
      (run.busy || recognizing) &&
      (inDraft || input.closest('.composer')?.contains(event.target as Node))
    ) {
      event.preventDefault()
      stop()
      return
    }
    if (
      !inDraft ||
      disabled ||
      images?.length ||
      files?.length ||
      mode !== 'ask' ||
      buffer.visible().text ||
      !last ||
      !window.getSelection()?.isCollapsed
    )
      return
    if (!conflict && event.key === 'ArrowUp') {
      event.preventDefault()
      edit(last)
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const next = swipes.items[swipes.index + (event.key === 'ArrowLeft' ? -1 : 1)]
      if (swipes.index >= 0 && next) {
        event.preventDefault()
        choose(next)
      }
    }
  })
  useEffect(() => {
    document.addEventListener('keydown', shortcut)
    return () => document.removeEventListener('keydown', shortcut)
  }, [])

  const status = run.syncing
    ? t('正在同步…')
    : run.stopping
      ? t('正在停止…')
      : run.reconnecting
        ? t('正在重连…')
        : run.progress?.operation.type === 'auto'
          ? `${t('自动接话')} · ${t('已完成')} ${run.progress.completedReplies ?? 0} / ${run.progress.operation.count}`
          : run.autoIndex
            ? `${t('自动切换备选中')} · ${run.autoIndex} / ${preferences.autoSwipe.limit}`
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
  const retry =
    last && canRetry(last, allow)
      ? (mode: 'swipe' | 'regenerate') => generate({ type: 'retry', id: last.id, mode })
      : undefined
  const { menu, more } = useChatMenus({
    chat,
    allow,
    disabled,
    open,
    select,
    notify,
    onError,
    setModal,
    plugins,
    timeline,
    generate,
    retry,
    hasBackground,
    background,
  })
  const visibleTurn = !run.draftOnly && (!outgoing || outgoing.parent === leaf)
  const { failure, replay } = run
  return (
    <main className="reading" inert={inactive} {...upload.events}>
      <div className="transcript">
        {back !== null && (
          <button type="button" className="branch-return" disabled={disabled} onClick={() => choose(back)}>
            {t('回到刚才的剧情')}
          </button>
        )}
        <History
          key={timeline.branch}
          reveal={reveal}
          editing={editing?.id}
          chat={chat}
          media={pictures.data}
          extendMedia={pictures.extend}
          before={pictures.render(null)}
          editedLine={timeline.editedLine}
          removed={timeline.removed}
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
              >
                {outgoing.draft.files?.map((file) => file.name).join(' · ')}
              </MessageRow>
            )
          }
          retryId={run.retryId}
          stream={visibleTurn && preferences.stream ? run.stream : undefined}
          drafts={visibleTurn && (preferences.stream || run.unsynced) ? run.progress?.drafts : undefined}
          status={run.busy && !run.unsynced ? status : undefined}
          onError={onError}
          row={(item, source, replacement, stream) => {
            const current = item.id === leaf
            const model = item.info ? describe(catalog, item.info.model, t('连接不可用')) : undefined
            return (
              <Fragment key={item.id}>
                <Message
                  generated={
                    <>
                      {pictures.render(item.id, true)}
                      {item.files && (
                        <Attachments
                          key={chat.cursor.revision}
                          chat={chat}
                          id={item.id}
                          files={item.files}
                          disabled={disabled || item.excluded}
                          change={(file) => void timeline.change(item.id, { file })}
                        />
                      )}
                    </>
                  }
                  insert={(choice) => {
                    const { text } = buffer.visible()
                    const value = text ? `${text}\n${choice}` : choice
                    if (value.length > 40000) {
                      notify(t('请缩短输入内容。'), 'warning')
                      return false
                    }
                    update(value, mode)
                    field.current?.focus()
                  }}
                  chat={chat}
                  line={item}
                  tags={tagsFor(item.id)}
                  model={model}
                  stream={stream}
                  replacement={replacement}
                  busy={busy || (editing !== undefined && editing.id !== item.id)}
                  selection={
                    picked && {
                      checked: picked.has(item.id),
                      disabled: busy || (picked.size >= removalLimit && !picked.has(item.id)),
                      toggle: () => timeline.toggleMessage(item.id),
                    }
                  }
                  editing={editing?.id === item.id ? editing : undefined}
                  editBlocked={!!conflict}
                  edit={(on) => (on ? edit(source) : timeline.cancelEdit())}
                  more={more(item, model)}
                  illustrate={(url) => void illustration(item.id, { select: url })}
                  removeIllustration={(url) => void illustration(item.id, { remove: url })}
                  background={background}
                  save={() => timeline.submitEdit(item)}
                  swipes={!outgoing && current && (allow || item.greeting) && isReply(item) ? swipes : undefined}
                  earlierGreeting={
                    !outgoing &&
                    !current &&
                    !item.excluded &&
                    !modal &&
                    (item.greeting === 'branch' || (item.greeting === 'initial' && last?.greeting === 'initial'))
                  }
                  choose={choose}
                  versions={() => setModal({ kind: 'versions', id: item.id })}
                  retry={current && retry ? () => retry('swipe') : undefined}
                />
                {pictures.render(item.id)}
              </Fragment>
            )
          }}
        />
      </div>
      <div className="composer-area" ref={observeDock}>
        {conflict && (
          <EditConflict
            edit={conflict}
            latest={chat.messages.find((line) => line.id === conflict.id)}
            disabled={disabled}
            resume={timeline.resumeEdit}
            discard={timeline.cancelEdit}
          />
        )}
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
            <button type="button" disabled={busy} onClick={cancelSelection}>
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
          replies={replies}
          preferences={preferences}
          hidden={!!picked}
          reading={reading}
          disconnected={disconnected}
          busy={busy}
          disabled={disabled}
          running={recognizing || !!privateTask || (run.busy && !run.unsynced)}
          stopping={run.stopping || run.syncing}
          status={recognizing ? t('正在等待插件…') : privateTask ? t('插件正在生成草稿…') : status}
          generate={generate}
          stop={stop}
          focus={focus}
          open={(kind) => setModal({ kind })}
          writeLine={timeline.writeLine}
          route={(text, submit) =>
            void plugins.route(text, (name) => {
              if (name && /^[a-z][\w.-]*$/i.test(name)) setModal({ kind: 'commands', source: buffer.current() })
              else submit()
            })
          }
          menu={menu}
          tray={
            <>
              {upload.tray}
              {documents.tray}
            </>
          }
          attachments={
            <>
              {plugins.attachments}
              {documents.button(disabled || mode === 'narrator' || mode === 'comment')}
            </>
          }
        />
      </div>
      {modal && 'action' in modal && (
        <Sheet
          title={
            modal.gallery
              ? t('角色图库')
              : modal.action.input?.images
                ? modal.action.label
                : `${modal.action.label} · ${modal.plugin.name}`
          }
          close={close}
          wide={!!modal.action.input || !!modal.result}
        >
          {modal.gallery ? (
            <ImageGallery
              actors={actors}
              path={path}
              panel={modal}
              background={background}
              use={(preset) => setModal({ ...modal, gallery: false, preset })}
            />
          ) : (
            <ActionContent
              panel={modal}
              path={path}
              actors={actors.map((a) => ({ id: a.id, name: a.data.name }))}
              submit={(value, options, intent) => plugins.invoke(modal, value, options, intent)}
              cancel={() => plugins.cancel(modal)}
              refine={() => setModal({ ...modal, result: undefined })}
              background={background}
              attach={(urls) => {
                if (modal.messageId) void illustration(modal.messageId, { images: urls }, modal.revision)
              }}
              save={(urls) => timeline.savePictures(urls, modal.revision)}
            />
          )}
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
            pluginActions={plugins.actions()}
            chat={chat}
            allowBranches={allow}
            autoBlocked={autoBlocked}
            busy={busy}
            buffer={buffer}
            generate={generate}
            generateCommand={(op, source) => generate(op, undefined, { source })}
            refresh={refreshChat}
            invalidateHistory={timeline.invalidateHistory}
            choose={(target) => (target === leaf ? close() : choose(target))}
            forkAlternative={(id, alternativeId) => setModal({ kind: 'fork', id, alternativeId, revision })}
            jump={jump}
            restore={timeline.restoreCheckpoint}
            notify={notify}
            onError={onError}
            close={close}
          />
        </AsyncSection>
      )}
    </main>
  )
}
