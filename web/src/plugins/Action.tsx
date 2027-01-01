import { faChevronLeft, faChevronRight, faRotateLeft } from '@fortawesome/free-solid-svg-icons'
import { useEffect, useRef, useState } from 'react'
import type { GeneratedImage, GeneratedRound } from '../../../shared/generated-images.ts'
import type { ImageTask } from '../../../shared/image-tasks.ts'
import { invalidFields } from '../../../shared/plugin-form.ts'
import {
  type ActionOptions,
  type InputSource,
  maxActionInput,
  type PluginAction,
  type PluginActionResult,
  type PluginSetting,
  type PluginValues,
  type PluginView,
  visibleSetting,
} from '../../../shared/plugins.ts'
import { request } from '../api.ts'
import { MessageImages } from '../chat/Images.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { useChoices } from './Choices.tsx'
import { DefaultProfiles, SettingInput, SettingsForm } from './SettingsForm.tsx'
import './plugin.css'

export interface Invocation {
  plugin: PluginView
  action: PluginAction
  revision: number
  messageId?: number
  initial?: string
  gallery?: boolean
  preset?: GeneratedRound
  speaker?: string
  image?: GeneratedImage
  task?: ImageTask
}

export type ActionPanel = Invocation & {
  pending?: boolean
  result?: PluginActionResult
  error?: string
}

export type EditorIntent = { repeat: true } | { edited: boolean }

const sources: Record<InputSource, string> = {
  last: '最后一条消息',
  raw: '最后消息原文',
  portrait: '人物肖像',
  recent: '近期对话',
  character: '角色描述',
  persona: '玩家描述',
  scene: '当前场景',
  background: '地点与背景',
}

async function prepareInput(
  path: string,
  panel: Invocation,
  task: { source: InputSource } | { rewrite: string; mode?: InputSource },
  actor: string | undefined,
  signal: AbortSignal,
) {
  const { plugin, action, revision, messageId } = panel
  const { text } = await request<{ text: string }>(
    `${path}/plugin-actions/${plugin.id}/${action.id}/prepare`,
    'POST',
    { task, revision, messageId, actor },
    signal,
  )
  signal.throwIfAborted()
  if ('rewrite' in task) return text
  return [action.input?.prefixes?.[task.source], text].filter(Boolean).join('\n')
}

type Props = {
  panel: ActionPanel
  path: string
  actors: { id: string; name: string }[]
  submit: (value: string, options: ActionOptions, intent: EditorIntent) => Promise<void>
  cancel?: () => void
  save: (images: string[]) => void
  attach: (images: string[]) => void
  background: (url: string) => void
  refine: () => void
}

export function ActionContent({ panel, path, actors, submit, cancel, save, refine, attach, background }: Props) {
  const t = useT()
  const { plugin, action, result } = panel
  const { input } = action
  const { initial, image, task } = panel
  const rounds = image?.rounds ?? []
  const [index, select] = useState(image?.index ?? 0)
  const round = rounds[index]
  const restored = task ?? panel.preset ?? rounds[image?.index ?? 0]
  const [extended, markExtended] = useState(!!panel.preset)
  const [append, setAppend] = useState(false)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const preview = useRef<HTMLElement>(null)
  const currentThumb = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (round) (currentThumb.current ?? preview.current)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [round])
  const [value, set] = useState(restored?.value ?? initial ?? '')
  const [previous, undo] = useState<{ value: string; source?: InputSource }>()
  const [actor, choose] = useState(
    () => actors.find((a) => a.id === (restored?.options.actor ?? panel.speaker))?.id ?? actors[0]?.id,
  )
  const [avatars, share] = useState(false)
  const [source, mode] = useState<InputSource | undefined>(restored?.options.source)
  const [overrides, change] = useState<PluginValues>(restored?.options.overrides ?? {})
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  useEffect(() => {
    if (!panel.pending) {
      setElapsed(0)
      return
    }
    const started = Date.now()
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [panel.pending])

  const target = input?.sources || input?.avatars ? actor : undefined
  const draftValues = { ...plugin.values, ...overrides }
  const inline = (f: PluginSetting) => !plugin.settingsUI && f.type === 'text' && f.inline
  const patch = (next: PluginValues) => {
    if (!Object.keys(next).every((key) => input?.overrides?.includes(key))) {
      fail(t('操作超出字段范围，未修改设置。'))
      return false
    }
    change((current) => ({ ...current, ...next }))
    return true
  }
  const allowedFields = plugin.settings.filter(
    (f): f is Exclude<PluginSetting, { type: 'secret' }> => f.type !== 'secret' && !!input?.overrides?.includes(f.key),
  )
  const visibleFields = allowedFields.filter((f) => visibleSetting(f, draftValues, plugin.settings))
  const active: PluginValues = {}
  for (const field of visibleFields) {
    const current = overrides[field.key]
    if (current !== undefined) active[field.key] = current
  }
  const modifiedCount = Object.keys(active).length
  // Retain hidden edits in the draft, but resolve choices against the values the action will receive.
  const mergedValues = { ...plugin.values, ...active }
  const discovery = useChoices(plugin, mergedValues)
  const issues = invalidFields(plugin.settings, mergedValues)
  const invalid = !value.trim() || value.length > maxActionInput || issues.length > 0

  function restoreGroup(keys: string[]) {
    change((current) => {
      const next = { ...current }
      for (const key of keys) if (input?.overrides?.includes(key)) delete next[key]
      return next
    })
  }

  const canUndo = previous && (previous.value !== value || previous.source !== source)

  function buildOptions(): ActionOptions {
    return {
      actor: target,
      avatars: avatars || undefined,
      source,
      overrides: modifiedCount ? active : undefined,
    }
  }

  function replace(text: string, nextSource?: InputSource) {
    undo({ value, source })
    mode(nextSource)
    set(text)
    fail('')
  }

  function reuse(item: GeneratedRound) {
    replace(item.value, item.options.source)
    change(item.options.overrides ?? {})
    choose(item.options.actor)
    share(false)
    prompt.current?.focus()
  }

  async function runSubmit(repeat?: GeneratedRound) {
    if (pending.current || panel.pending || (repeat ? task : invalid)) return
    const text = repeat?.value ?? value
    const options = repeat?.options ?? buildOptions()
    if (repeat && options.avatars && (!avatars || options.actor !== target)) {
      fail(t('请先复用本轮参数，再勾选本次头像授权。'))
      return
    }
    fail('')
    share(false)
    await submit(text, options, repeat ? { repeat: true } : { edited: !!(extended || image || task) })
  }

  async function prepare(task: { source: InputSource } | { rewrite: string; mode?: InputSource }) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    wait(true)
    fail('')
    try {
      const text = await prepareInput(path, panel, task, target, controller.signal)
      const next = append && value && 'source' in task ? `${value}\n${text}` : text
      if (next.length > maxActionInput) return fail(t('请缩短输入内容。'))
      markExtended('rewrite' in task)
      replace(next, 'source' in task ? task.source : source)
    } catch (e) {
      if (!controller.signal.aborted) fail(e instanceof Error && e.message ? e.message : t('读取失败，请重试。'))
    } finally {
      pending.current = null
      wait(false)
    }
  }

  function output(result: PluginActionResult) {
    const images = 'images' in result ? result.images : undefined
    return (
      <div className="stack">
        {result.text && <p>{result.text}</p>}
        <MessageImages images={images} />
        <div className="row">
          {images?.map((url, index) => (
            <div className="plugin-choices" key={index}>
              <a href={url} download>
                {t('下载图片')}
                {images.length > 1 ? ` ${index + 1}` : ''}
              </a>
              <button type="button" onClick={() => background(url)}>
                {t('设为会话背景')}
                {images.length > 1 ? ` ${index + 1}` : ''}
              </button>
              {images.length > 1 && !input?.images && panel.messageId && (
                <button type="button" disabled={panel.pending} onClick={() => attach([url])}>
                  {t('选为配图')} {index + 1}
                </button>
              )}
            </div>
          ))}
          {images && !input?.images && panel.messageId && (
            <button type="button" className="primary" disabled={panel.pending} onClick={() => attach(images)}>
              {t('添加为消息配图')}
            </button>
          )}
          {images && !input?.images && (
            <button type="button" disabled={panel.pending} onClick={() => save(images)}>
              {t('将图片保存为当前分支的私密批注')}
            </button>
          )}
          {input && !input?.images && (
            <>
              <button type="button" disabled={invalid} onClick={() => void runSubmit()}>
                {t('再来一张')}
              </button>
              <button type="button" onClick={refine}>
                {t('修改后重试')}
              </button>
            </>
          )}
        </div>
      </div>
    )
  }

  if (result) return output(result)
  const progress = (
    <div className="stack" role="status">
      <progress />
      <div className="spread">
        <small>{t('正在执行插件操作…')}</small>
        {elapsed > 0 && <small>{elapsed}s</small>}
      </div>
      {input && cancel && (
        <button type="button" onClick={cancel}>
          {t('停止等待并返回编辑')}
        </button>
      )}
    </div>
  )
  if (!input || panel.pending) return progress

  const avatarControl = input.avatars && (
    <label>
      <input type="checkbox" checked={avatars} onChange={(e) => share(e.target.checked)} />
      {t('本次允许使用模板引用的角色与玩家头像')}
    </label>
  )
  const materials = input.sources?.length ? (
    <div className="plugin-choices">
      {input.sources.map((key) => (
        <button
          type="button"
          key={key}
          aria-pressed={source === key}
          disabled={busy}
          onClick={() => void prepare({ source: key })}
        >
          {t(sources[key])}
        </button>
      ))}
      {input?.images && (
        <label>
          <input type="checkbox" checked={append} disabled={busy} onChange={(e) => setAppend(e.target.checked)} />
          {t('追加到末尾')}
        </label>
      )}
      {(value !== (initial ?? '') || source) && (
        <button type="button" disabled={busy} onClick={() => replace(initial ?? '')}>
          {t('还原输入')}
        </button>
      )}
    </div>
  ) : null
  const editor = (
    <form
      className="stack plugin-prompt"
      onSubmit={(event) => {
        event.preventDefault()
        void runSubmit()
      }}
    >
      {actors.length > 1 && (input.sources || input.avatars) && (
        <label className="field">
          {t('使用角色')}
          <select
            disabled={busy}
            value={actor}
            onChange={(event) => {
              choose(event.target.value)
              share(false)
            }}
          >
            {actors.map((p) => (
              <option value={p.id} key={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {!input?.images && materials}
      <label className="field">
        {input.label}
        <textarea
          ref={prompt}
          rows={input?.images ? 4 : 6}
          value={value}
          required
          disabled={busy}
          maxLength={maxActionInput}
          onChange={(event) => set(event.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              e.currentTarget.form?.requestSubmit()
            }
          }}
        />
      </label>
      {(input.rewrite || canUndo) && (
        <div className="stack">
          <div className="plugin-choices">
            {input.rewrite && (
              <button
                type="button"
                disabled={busy || invalid}
                onClick={() => void prepare({ rewrite: value, mode: source })}
              >
                {t(input?.images ? 'AI 整理提示词' : '用当前聊天模型整理提示词')}
              </button>
            )}
            {canUndo && (
              <button type="button" disabled={busy} onClick={() => replace(previous.value, previous.source)}>
                <Icon icon={faRotateLeft} size={13} />
                {t('撤回上一步文本')}
              </button>
            )}
          </div>
          {input.rewrite && !input?.images && (
            <small>{t('仅将上方文本和插件指令发给模型，可能产生费用。结果仍需确认。')}</small>
          )}
        </div>
      )}
      {busy && <small role="status">{t('正在处理输入…')}</small>}

      {input?.images && materials && (
        <details>
          <summary>{t('添加素材')}</summary>
          {materials}
          {avatarControl}
        </details>
      )}
      {input.overrides && (
        <DefaultProfiles plugin={plugin} values={mergedValues} patch={patch} allowed={input.overrides} />
      )}
      {visibleFields.filter(inline).map((field) => (
        <SettingInput
          key={field.key}
          field={field}
          values={mergedValues}
          change={(v) => change({ ...overrides, [field.key]: v })}
        />
      ))}
      {visibleFields.length > 0 && (
        <details>
          <summary>
            {t('仅调整本次参数')}
            {modifiedCount > 0 ? ` · ${t('已修改')} ${modifiedCount}` : ''}
          </summary>
          <div className="stack">
            <SettingsForm
              plugin={plugin}
              values={mergedValues}
              patch={patch}
              discovery={discovery}
              allowed={allowedFields.filter((f) => !inline(f)).map((f) => f.key)}
              onRestoreGroup={restoreGroup}
            />
            {discovery.resources.map(
              (g) =>
                g.error && (
                  <small key={g.id} role="alert">
                    {g.error}
                  </small>
                ),
            )}
            <button type="button" disabled={!Object.keys(overrides).length} onClick={() => change({})}>
              {t('还原插件参数')}
            </button>
          </div>
        </details>
      )}
      {input.avatars && (!input?.images || !input.sources?.length) && avatarControl}
      {!input?.images && input.description && <small>{input.description}</small>}
      {value.length > maxActionInput && <small role="alert">{t('请缩短输入内容。')}</small>}
      <div className="stack plugin-submit">
        {issues.length > 0 && (
          <small role="alert">
            {t('请检查设置中的无效值。')} {issues.map((f) => f.label).join(' · ')}
            {issues.some((f) => !visibleFields.some((field) => field.key === f.key)) &&
              t('请调整关联选项或在插件设置中修改。')}
          </small>
        )}
        {(error || panel.error) && <small role="alert">{error || panel.error}</small>}
        <button type="submit" className="primary" disabled={invalid || busy}>
          {input.submit ?? t('执行')}
        </button>
      </div>
    </form>
  )
  if (!input.images) return editor
  return (
    <div className="image-studio">
      {editor}
      {round && (
        <section ref={preview} className="stack image-round" aria-label={t('生成结果')}>
          <div className="spread">
            <div className="row">
              <IconButton
                label={t('上一轮')}
                icon={faChevronLeft}
                disabled={!index}
                onClick={() => select(index - 1)}
              />
              <small aria-live="polite">
                {index + 1} / {rounds.length}
              </small>
              <IconButton
                label={t('下一轮')}
                icon={faChevronRight}
                disabled={index + 1 === rounds.length}
                onClick={() => select(index + 1)}
              />
            </div>
            <button type="button" disabled={busy} onClick={() => reuse(round)}>
              {t('复用本轮参数')}
            </button>
            <button type="button" disabled={busy || panel.pending || !!task} onClick={() => void runSubmit(round)}>
              {t('再来一张')}
            </button>
          </div>
          {rounds.length > 1 && (
            <div className="round-thumbnails">
              {rounds.map((item, i) => (
                <button
                  type="button"
                  key={i}
                  ref={i === index ? currentThumb : undefined}
                  aria-pressed={i === index}
                  aria-label={`${t('查看生成记录')} ${i + 1}`}
                  title={item.value}
                  onClick={() => select(i)}
                >
                  <img src={item.result.images[0]} alt="" loading="lazy" />
                </button>
              ))}
            </div>
          )}
          <small className="round-prompt" title={round.value}>
            {round.value}
          </small>
          {output(round.result)}
        </section>
      )}
    </div>
  )
}
