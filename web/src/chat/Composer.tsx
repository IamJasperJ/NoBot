import {
  faArrowRight,
  faCircleStop,
  faCommentDots,
  faComments,
  faEyeSlash,
  faMasksTheater,
  faPlay,
  faSquarePollHorizontal,
  faTerminal,
  faUser,
  faUserPen,
  faUserSecret,
  faVolumeXmark,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, type RefObject, useId, useLayoutEffect, useSyncExternalStore } from 'react'
import type { Operation } from '../../../shared/generation.ts'
import { shouldWriteOnly } from '../../../shared/group.ts'
import { hasContent } from '../../../shared/images.ts'
import type { Appearance } from '../appearance.ts'
import { editorEvents, editorSubmit } from '../frontend-events.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { line as glyph } from '../icons.ts'
import { ActionList } from './ActionList.tsx'
import type { Draft, DraftBuffer } from './drafts.ts'
import type { ReplyOptions } from './replies.ts'

type Props = {
  buffer: DraftBuffer
  field: RefObject<HTMLTextAreaElement | null>
  replies: ReplyOptions
  preferences: Appearance
  hidden: boolean
  reading: boolean
  disconnected?: boolean
  busy: boolean
  disabled: boolean
  running: boolean
  stopping: boolean
  status: string
  menu: ReactNode
  modelPicker: ReactNode
  tray: ReactNode
  attachments: ReactNode
  generate: (input: Operation) => void
  stop: () => void
  focus: () => void
  open: (id: 'preview' | 'auto' | 'commands' | 'as' | 'hint') => void
  writeLine: (draft: Draft) => void
  onPicture: (text: string, unmatched: () => void) => boolean
  onCommand: (name: string, argument: string) => boolean
}

function fitDraft(input: HTMLTextAreaElement) {
  input.style.height = 'auto'
  if (input.scrollHeight > input.clientHeight) input.style.height = `${input.scrollHeight}px`
}

export function Composer({
  buffer,
  field,
  replies,
  preferences,
  hidden,
  reading,
  disconnected,
  busy,
  disabled,
  running,
  stopping,
  status,
  menu,
  modelPicker,
  tray,
  attachments,
  generate,
  stop,
  focus,
  open,
  writeLine,
  onPicture,
  onCommand,
}: Props) {
  const formId = useId()
  const t = useT()
  const draft = useSyncExternalStore(buffer.subscribe, buffer.visible)
  const { mode, text, images, files } = draft
  const attached = !!images?.length || !!files?.length
  const update = buffer.write
  const { leaf, actors, player, group, canFollow, canContinue } = replies
  const hasInput = hasContent(draft)
  const writeOnly = group && mode === 'ask' && shouldWriteOnly(replies.mode, actors, text, images, files)
  const labels = { ask: t('发送'), narrator: t('旁白'), comment: t('私密批注'), player: t('只写入我的台词') }
  const action = writeOnly ? t('仅发送我的台词') : mode === 'ask' && !text && !attached ? t('让角色接话') : labels[mode]
  const toggle = reading ? t('恢复工具栏') : t('沉浸阅读')
  useLayoutEffect(() => fitDraft(field.current!), [field, text, hidden])
  useLayoutEffect(() => {
    const input = field.current!
    let width = input.clientWidth
    const observer = new ResizeObserver(() => {
      if (!input.clientWidth || width === input.clientWidth) return
      width = input.clientWidth
      fitDraft(input)
    })
    observer.observe(input)
    return () => observer.disconnect()
  }, [field])

  function send(target?: string) {
    if (disabled) return
    if (hasInput) editorSubmit('composer')
    const command = mode === 'ask' && !target && !attached && /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim())
    if (command && onCommand(command[1]!, command[2] ?? '')) return
    if (mode === 'ask' && !command && !target && !attached && onPicture(text, submit)) return
    submit()
    function submit() {
      if (mode === 'ask' && (target || !writeOnly)) {
        if (hasInput) generate({ type: 'ask', text, target, images, files })
        else if (!text && leaf) generate({ type: 'follow', target })
      } else if (hasInput) writeLine(draft)
    }
  }
  return (
    <div className="composer" hidden={hidden}>
      {running && <output>{status}</output>}
      {!busy && writeOnly && <output>{t('仅写入台词。用 @ 点名，或在写作工具中指定回复。')}</output>}
      {mode !== 'ask' && (
        <div className="spread">
          {labels[mode]} · {t('仅写入')}
          <IconButton icon={faXmark} label={t('取消')} onClick={() => update(text)} />
        </div>
      )}
      {tray}
      <form
        id={formId}
        className="draft-form"
        onSubmit={(event) => {
          event.preventDefault()
          send()
        }}
      >
        <textarea
          {...editorEvents('composer')}
          className="draft"
          ref={field}
          rows={1}
          maxLength={40000}
          value={text}
          aria-label={t('消息草稿')}
          placeholder={
            disconnected && mode === 'ask'
              ? t('未连接到 API！')
              : player
                ? `${player.data.name} · ${t('写下动作或对白…')}`
                : t('写下动作或对白…')
          }
          onChange={(e) => update(e.target.value, mode)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
            if (
              !e.ctrlKey &&
              !e.metaKey &&
              (preferences.enter === 'modifier' ||
                (preferences.enter === 'auto' && matchMedia('(pointer: coarse)').matches))
            )
              return
            e.preventDefault()
            if (hasInput) send()
          }}
        />
      </form>
      <div className="writing-bar">
        {menu}
        <ActionList
          label={t('写作工具')}
          icon={glyph.spark}
          actions={() => [
            {
              label: t('让角色接话'),
              icon: faComments,
              disabled: disabled || !canFollow,
              run: () => generate({ type: 'follow' }),
            },
            group &&
              mode === 'ask' && {
                label: t('自动接话'),
                icon: faPlay,
                disabled,
                run: () => open('auto'),
              },
            canContinue && {
              label: t('续写最后一条回复'),
              icon: faArrowRight,
              disabled,
              run: () => generate({ type: 'continue' }),
            },
            {
              label: t('代拟我的台词'),
              icon: faUserSecret,
              disabled: disabled || mode !== 'ask',
              run: () => open('hint'),
            },
            { label: t('命令与快捷回复'), icon: faTerminal, disabled, run: () => open('commands') },
            actors.length > 0 && {
              label: t('以角色身份写入'),
              icon: faUserPen,
              disabled: disabled || attached,
              run: () => open('as'),
            },
            {
              label: t('预览提示词'),
              icon: faSquarePollHorizontal,
              disabled: disabled || mode !== 'ask' || (!hasInput && !leaf),
              run: () => open('preview'),
            },
            ...(group && mode === 'ask'
              ? actors.map((m) => ({
                  key: m.id,
                  label: `${m.data.name} · ${hasInput ? t('发送并指定回复') : t('单独接话')}`,
                  icon: m.muted ? faVolumeXmark : faUser,
                  disabled: disabled || (!hasInput && (!!text || !leaf)),
                  run: () => send(m.id),
                }))
              : []),
            ...(['narrator', 'comment', 'player'] as const).map((kind) => ({
              heading: kind === 'narrator' ? t('仅写入') : undefined,
              label: labels[kind],
              icon: { narrator: faMasksTheater, comment: faEyeSlash, player: faCommentDots }[kind],
              disabled: disabled || (attached && kind !== 'player'),
              run: () => {
                update(text, kind)
                field.current?.focus()
              },
            })),
          ]}
        />
        {attachments}
        {modelPicker}
        <IconButton
          className="reading-toggle"
          size={17}
          label={toggle}
          icon={reading ? glyph.collapse : glyph.expand}
          onClick={focus}
        />
        {running ? (
          <IconButton
            key="stop"
            className="send-message"
            label={t('停止')}
            icon={faCircleStop}
            size={16}
            disabled={stopping}
            onClick={stop}
          />
        ) : (
          <IconButton
            key="send"
            type="submit"
            form={formId}
            className="send-message"
            label={action}
            icon={glyph.arrow}
            size={19}
            disabled={disabled || (!hasInput && (!!text || mode !== 'ask' || !canFollow))}
          />
        )}
      </div>
    </div>
  )
}
