import './settings.css'
import {
  faFileCirclePlus,
  faFileExport,
  faFileImport,
  faFloppyDisk,
  faGear,
  faLink,
  faLinkSlash,
  faPencil,
  faTrashCan,
} from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { Fragment, useRef, useState } from 'react'
import { effectiveBudget } from '../../../shared/endpoints.ts'
import type { ImportReport } from '../../../shared/prompt-exchange.ts'
import type { GenerationSettings, generationCapabilities } from '../../../src/prompt/generation.ts'
import type { Preset } from '../../../src/prompt/preset.ts'
import type { PresetRecord } from '../../../src/prompt/store.ts'
import { ApiError, chatPath, type PanelProps, request, useAction, useData } from '../api.ts'
import type { Look } from '../appearance.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { presetPath as path, usePreset } from '../queries/presets.ts'
import { AutoSwipeSettings } from './AutoSwipe.tsx'
import { Completion, Reasoning } from './Completion.tsx'
import { Amount, Choice, Drawer, Toggle, useDraft } from './controls.tsx'
import { CharacterFields, FormatGrid, MessageFields, QuickPrompts, StopSequences, Templates } from './Formats.tsx'
import { MacroBrowser } from './MacroBrowser.tsx'
import { usePresetFiles } from './PresetFiles.tsx'
import { PresetRemoval, presetChoices } from './PresetRemoval.tsx'
import { PromptList } from './PromptList.tsx'
import { Report } from './PromptTools.tsx'

const drafts = new Map<string, PresetRecord>()
const sample = {
  contextWindow: ['上下文长度', 256, 10_000_000, 131072],
  maxTokens: ['最大回复', 1, 1_000_000, 0],
  temperature: ['温度', 0, 2, 2],
  topP: ['Top P', 0, 1, 1],
  topK: ['Top K', 0, 100000, 200],
  topA: ['Top A', 0, 1, 1],
  minP: ['Min P', 0, 1, 1],
  frequencyPenalty: ['频率惩罚', -2, 2, 2],
  presencePenalty: ['存在惩罚', -2, 2, 2],
  repetitionPenalty: ['重复惩罚', 0, 10, 2],
  seed: ['随机种子', 0, 2147483647, 0],
} satisfies Record<Exclude<keyof GenerationSettings, 'stop'>, [string, number, number, number]>
const scanning = [
  ['scanDepth', '扫描深度', 1000],
  ['loreBudgetPercent', '上下文占比（%）', 100],
  ['loreBudget', '预算上限'],
  ['minActivations', '最少激活条数'],
  ['minActivationDepth', '最少激活扫描上限', 1000],
  ['recursion', '最大递归步数', 1000],
] as const

type Capabilities = ReturnType<typeof generationCapabilities> & { model: string; label: string }

export function Generation({ look, ...props }: PanelProps & { look: Look }) {
  return <PresetPanel props={props} look={look} />
}

export function Formatting(props: PanelProps) {
  return <PresetPanel props={props} />
}

function PresetPanel({ props, look }: { props: PanelProps; look?: Look }) {
  const t = useT()
  const [report, setReport] = useState<ImportReport>()
  const current = props.chat?.options.promptPreset ?? props.world.promptPreset
  const key = `${props.world.world.id}/${props.chat?.cursor.id}/${current}`
  const { list, data: record, error } = usePreset(current)
  if (error) return <p role="alert">{error.message || t('无法加载预设。')}</p>
  if (!list || !record) return <small>{t('加载中…')}</small>
  return (
    <PresetEditor
      report={report}
      setReport={setReport}
      look={look}
      key={key}
      cacheKey={key}
      props={props}
      record={record}
      list={presetChoices(list, t)}
    />
  )
}

function PresetEditor({
  report,
  setReport,
  look,
  cacheKey,
  props,
  record,
  list,
}: {
  look?: Look
  report?: ImportReport
  setReport: (report?: ImportReport) => void
  cacheKey: string
  props: PanelProps
  record: PresetRecord
  list: ReturnType<typeof presetChoices>
}) {
  const t = useT()
  const [removing, askRemoval] = useState<(typeof list)[number]>()
  const cache = useQueryClient()
  const { app, world, chat, notify, refresh, busy } = props
  const { pending, run } = useAction(
    {
      refresh,
      notify,
      onError(error) {
        if (error instanceof ApiError && error.status === 409) void refresh(['presets']).catch(props.onError)
        props.onError(error)
      },
    },
    'presets',
    'chat',
    'world',
    'regex',
  )
  const [draft, set] = useDraft(drafts, cacheKey)
  const data = draft ?? record
  const { id, preset, builtin, revision } = data
  const [copy, setCopy] = useState(`${preset.name.slice(0, 110)} · ${t('副本')}`)
  const [unlocked, unlock] = useState(false)
  const nameField = useRef<HTMLInputElement>(null)
  const copyField = useRef<HTMLInputElement>(null)
  const manager = useRef<HTMLDetailsElement>(null)
  const model = chat?.options.model ?? app.settings.model ?? ''
  const { data: caps, error } = useData<Capabilities>(`/providers/capabilities?model=${encodeURIComponent(model)}`)
  const update = (values: Partial<Preset>) => set({ ...data, preset: { ...preset, ...values } })
  const g = preset.generation ?? {}
  const streamOnly = caps?.supportsBuffered === false
  const streaming = streamOnly || preset.completion?.stream !== false
  const effective =
    caps &&
    effectiveBudget(
      caps,
      g.contextWindow,
      g.maxTokens ?? app.settings.maxTokens,
      g.maxTokens === undefined ? 'preferences' : 'preset',
      streaming,
    )
  const stopNote = unsupported('stop')
  const defaultSampling = world.rules.isDefault ? 'standard' : 'extended'
  const editor = { preset, update }
  const blocked = pending || busy
  const stale = revision !== record.revision
  const cannotSave = blocked || !draft || stale || !preset.name.trim()
  const setWorld = (preset: string | null) =>
    request(`/worlds/${world.world.id}/prompt-preset`, 'PUT', { preset, updatedAt: world.world.updatedAt })
  const apply = (next: string | null) =>
    chat
      ? request(chatPath(chat), 'PATCH', { revision: chat.cursor.revision, options: { promptPreset: next } })
      : setWorld(next)
  const current = list.find((p) => p.id === id)
  const others = list.filter((p) => !p.builtin && p.id !== id)
  const removal = removing && (
    <PresetRemoval
      target={removing}
      choices={list}
      disabled={blocked}
      unsaved={Array.from(drafts.values()).some((entry) => entry.id === removing.id)}
      decide={(choice) => {
        askRemoval(undefined)
        if (!choice) return
        run(async () => {
          const url = `${path}/${removing.id}`
          await request(url, 'DELETE', { revision: removing.revision, ...choice })
          for (const [key, entry] of drafts) if (entry.id === removing.id) drafts.delete(key)
          cache.removeQueries({ queryKey: [url] })
          if (removing.id === id) setReport(undefined)
        }, t('预设已删除'))
      }}
    />
  )
  async function activate(next: PresetRecord) {
    try {
      await apply(next.id)
      cache.setQueryData([`${path}/${next.id}`, next.revision], next)
    } catch (e) {
      await refresh(['presets', 'world', 'chat'])
      throw new Error(t('副本已保存，启用失败，请手动选择。'), { cause: e })
    }
  }
  const payload = () => (g.stop ? { ...preset, generation: { ...g, stop: g.stop.filter(Boolean) } } : preset)
  function save(asCopy: boolean) {
    if (g.contextWindow && g.maxTokens && g.contextWindow <= g.maxTokens)
      return notify(t('最大回复需要小于上下文长度。'), 'warning')
    run(
      async () => {
        if (asCopy) {
          await activate(
            await request<PresetRecord>(path, 'POST', {
              ...payload(),
              name: copy.trim(),
              ...(!builtin && !stale && { copyFrom: { id, revision } }),
            }),
          )
        } else {
          const saved = await request<PresetRecord>(`${path}/${id}`, 'PUT', { preset: payload(), revision })
          cache.setQueryData([`${path}/${id}`, saved.revision], saved)
        }
        set(undefined)
      },
      asCopy ? t('副本已保存并启用') : t('预设已更新'),
    )
  }
  const { files, download, controls } = usePresetFiles({
    props,
    record,
    draft,
    stale,
    payload,
    run,
    activate,
    setReport,
  })
  function unsupported(key: keyof GenerationSettings) {
    return caps && !caps.supported.includes(key) ? t('当前模型不采用') : undefined
  }
  function slider(key: keyof typeof sample) {
    const [label, min, max, range] = sample[key]
    const limit =
      key === 'contextWindow' && caps?.windowSource !== 'connection'
        ? caps?.contextWindow
        : key === 'maxTokens' && caps?.outputSource !== 'connection'
          ? caps?.maxTokens
          : undefined
    const inherit =
      key === 'contextWindow'
        ? caps?.contextWindow
        : key === 'temperature' || key === 'maxTokens'
          ? app.settings[key]
          : undefined
    return (
      <Fragment key={key}>
        <Amount
          label={t(label)}
          value={g[key]}
          note={unsupported(key)}
          unit={key === 'contextWindow' || key === 'maxTokens' ? ' (Token)' : undefined}
          placeholder={inherit?.toString() ?? t('自动')}
          min={min}
          max={max}
          range={key === 'contextWindow' ? (unlocked ? max : (limit ?? range)) : range}
          step={['contextWindow', 'maxTokens', 'topK', 'seed'].includes(key) ? '1' : 'any'}
          change={(value) => update({ generation: { ...g, [key]: value } })}
        />
        {limit !== undefined && (g[key] ?? 0) > limit && (
          <small>
            {t('实际受限于')} · {limit}
          </small>
        )}
      </Fragment>
    )
  }
  const toggle = (key: keyof Preset, label: string) => (
    <Toggle label={t(label)} value={preset[key] === true} change={(value) => update({ [key]: value })} />
  )
  const selector = (scope: 'world' | 'chat') => (
    <label className="field">
      <select
        aria-label={scope === 'chat' ? t('本会话预设') : t('世界默认预设')}
        disabled={blocked}
        value={scope === 'chat' ? (chat?.options.promptPreset ?? '') : world.promptPreset}
        onChange={(e) => {
          const next = e.target.value || null
          run(() => (scope === 'chat' ? apply(next) : setWorld(next)), t('预设已切换'))
        }}
      >
        {scope === 'chat' && (
          <option value="">
            {t('跟随世界')} · {list.find((x) => x.id === world.promptPreset)?.label}
          </option>
        )}
        {list.map((x) => (
          <option key={x.id} value={x.id}>
            {x.label}
          </option>
        ))}
      </select>
    </label>
  )
  function expand(panel: HTMLDetailsElement | null) {
    if (!panel) return
    panel.open = true
    panel.scrollIntoView({ block: 'start' })
    panel.querySelector('summary')?.focus()
  }
  const tools = (
    <div className="setting-tools">
      {chat && (
        <IconButton
          icon={chat.options.promptPreset ? faLinkSlash : faLink}
          label={chat.options.promptPreset ? t('跟随世界') : t('将当前预设固定到本会话')}
          disabled={blocked}
          onClick={() => run(() => apply(chat.options.promptPreset ? null : id), t('预设已切换'))}
        />
      )}
      <IconButton icon={faFileImport} label={t('导入预设')} onClick={() => expand(files.current)} />
      <IconButton
        icon={faFileExport}
        label={t('导出预设')}
        onClick={() => (stale || record.scripts ? expand(files.current) : download('native'))}
      />
      {(chat || others.length > 0) && (
        <IconButton icon={faGear} label={t('管理预设')} onClick={() => expand(manager.current)} />
      )}
    </div>
  )
  const selectPreset = (
    <div className="setting-tools preset-selector">
      {selector(chat ? 'chat' : 'world')}
      <IconButton
        icon={faFloppyDisk}
        type="submit"
        label={t('更新当前预设')}
        title={builtin ? t('内置预设可另存为副本。') : t('更新当前预设')}
        disabled={builtin || cannotSave}
      />
      <IconButton
        icon={faPencil}
        label={t('重命名预设')}
        title={builtin ? t('内置预设可另存为副本。') : t('重命名预设')}
        disabled={builtin}
        onClick={() => nameField.current?.select()}
      />
      <IconButton icon={faFileCirclePlus} label={t('另存预设')} onClick={() => copyField.current?.select()} />
      <IconButton
        icon={faTrashCan}
        label={t('删除预设')}
        disabled={blocked || builtin || !current}
        title={builtin ? t('内置预设不能删除。') : t('删除预设')}
        onClick={() => askRemoval(current)}
      />
    </div>
  )
  return (
    <form
      className="preset-editor"
      onSubmit={(e) => {
        e.preventDefault()
        save(builtin || (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'copy')
      }}
    >
      <fieldset disabled={pending} className="stack">
        {look && (
          <>
            <div className="spread standout preset-heading">
              <strong>{t('对话补全预设')}</strong>
              {tools}
            </div>
            {selectPreset}
          </>
        )}
        {report && <Report data={report} />}
        {error && <small role="alert">{error.message || t('无法检查模型支持。')}</small>}
        {look ? (
          <>
            <div className="row">
              <Toggle value={unlocked} label={t('扩大滑块范围')} change={unlock} />
              <small>{t('只改变滑块范围，不改变已有上限。')}</small>
            </div>
            {slider('contextWindow')}
            {slider('maxTokens')}
            {caps && effective && (
              <>
                <small>
                  {caps.label} · {t('有效窗口')} {effective.window} · {t('预留回复')} {effective.output}
                </small>
                {(caps.windowSource === 'connection' || caps.outputSource === 'connection') && (
                  <small>
                    {t('上游未声明时优先使用预设。预设留空时才使用这些默认值。')} {caps.contextWindow} /{' '}
                    {caps.maxTokens}
                  </small>
                )}
              </>
            )}
            <small>{t('留空沿用默认值。')}</small>
            <Reasoning
              {...editor}
              levels={caps?.reasoningLevels}
              summary={caps?.supportsReasoningSummary}
              reasoning={caps?.reasoning}
              budget={caps?.supportsReasoningBudget}
              output={effective?.output}
            />
            <hr />
            <div>
              <Toggle
                label={t('向服务端请求流式响应')}
                value={streaming}
                disabled={streamOnly}
                change={(stream) => update({ completion: { ...preset.completion, stream } })}
              />
              <small>
                {streamOnly
                  ? t('当前模型固定使用流式请求，预设中的选择会保留。')
                  : t('保存预设后生效。关闭时需等待模型返回完整回复。')}
                {streaming && !look.value.stream && (
                  <>
                    <br />
                    {t('本设备已在用户设置中关闭「逐段显示回复」。')}
                  </>
                )}
              </small>
            </div>
            <AutoSwipeSettings look={look} />
            {(['temperature', 'frequencyPenalty', 'presencePenalty', 'topP'] as const).map(slider)}
            <Drawer title={t('快速提示词编辑')}>
              <QuickPrompts {...editor} />
            </Drawer>
            <Drawer title={t('格式与模板')}>
              <MessageFields {...editor} />
              <Templates {...editor} />
            </Drawer>
            <label className="field">
              <span>
                {t('随机种子')} <small>{unsupported('seed')}</small>
              </span>
              <small>{t('留空时由模型随机选择。')}</small>
              <input
                type="number"
                aria-label={t('随机种子')}
                min={0}
                max={sample.seed[2]}
                placeholder={t('自动')}
                value={g.seed ?? ''}
                onChange={(e) =>
                  update({ generation: { ...g, seed: e.target.value ? e.target.valueAsNumber : undefined } })
                }
              />
            </label>
            <Drawer title={t('角色与群聊')}>
              <CharacterFields {...editor} />
            </Drawer>
            <Drawer title={t('高级采样')}>
              {caps?.extendedSampling && (
                <>
                  <Choice
                    label={t('采样模式')}
                    value={preset.samplingMode ?? 'auto'}
                    options={{
                      auto: defaultSampling === 'standard' ? '跟随世界（标准）' : '跟随世界（扩展）',
                      standard: '标准',
                      extended: '扩展',
                    }}
                    change={(mode) => update({ samplingMode: mode === 'auto' ? undefined : mode })}
                  />
                  <small>
                    {t(
                      (preset.samplingMode ?? defaultSampling) === 'standard'
                        ? '下列四项保留在预设中，切换到扩展模式才会发送。'
                        : '将发送下列已设置的参数，请确认端点支持。',
                    )}
                  </small>
                </>
              )}
              {(['topK', 'repetitionPenalty', 'minP', 'topA'] as const).map(slider)}
              <strong>{t('停止序列')}</strong>
              {stopNote && <small>{t('此模型不接收停止字符串，仅在本地处理。')}</small>}
              <StopSequences {...editor} />
            </Drawer>
            <Drawer title={t('世界书扫描')}>
              <div className="scan-settings">
                {scanning.map(([key, label, max]) =>
                  key === 'recursion' && !preset.recursive ? null : (
                    <Amount
                      label={t(label)}
                      key={key}
                      value={preset[key]}
                      step={key === 'loreBudgetPercent' ? 'any' : '1'}
                      max={max}
                      range={max ?? (key === 'loreBudget' ? 65536 : 100)}
                      change={(value) => update({ [key]: value })}
                    />
                  ),
                )}
              </div>
              <Choice
                label={t('条目优先级')}
                value={preset.characterStrategy}
                options={{ characterFirst: '角色优先', globalFirst: '公共条目优先', evenly: '混合排序' }}
                change={(characterStrategy) => update({ characterStrategy })}
              />
              {toggle('recursive', '递归扫描')}
              {toggle('includeNames', '扫描发言者名称')}
              {toggle('matchWholeWords', '全词匹配')}
              {toggle('caseSensitive', '区分大小写')}
              {toggle('useGroupScoring', '分组评分')}
            </Drawer>
            <Completion {...editor} />
            <PromptList {...editor} props={props} source={{ id, revision }} />
            <MacroBrowser chat={props.chat} />
          </>
        ) : (
          <FormatGrid
            {...editor}
            tools={tools}
            selectPreset={selectPreset}
            supportsStop={caps?.supported.includes('stop')}
          />
        )}
        {!builtin && (
          <>
            <small>{t('修改预设会影响所有引用它的会话。')}</small>
            <label className="field">
              {t('预设名称')}
              <input
                ref={nameField}
                maxLength={120}
                value={preset.name}
                onChange={(e) => update({ name: e.target.value })}
              />
            </label>
          </>
        )}
        <label className="field">
          {t('副本名称')}
          <input ref={copyField} maxLength={120} value={copy} onChange={(e) => setCopy(e.target.value)} />
        </label>
        <button
          type="submit"
          value="copy"
          className={builtin ? 'primary' : undefined}
          disabled={blocked || !copy.trim()}
        >
          {stale ? t('仅另存草稿并启用') : t('另存并启用')}
        </button>
        {controls}
        {(chat || others.length > 0) && (
          <details ref={manager}>
            <summary>{t('管理预设')}</summary>
            <div className="stack">
              {chat && (
                <>
                  <strong>{t('世界默认预设')}</strong>
                  {selector('world')}
                  <small>{t('仅影响跟随世界的会话。')}</small>
                </>
              )}
              {others.map((p) => (
                <div className="spread" key={p.id}>
                  <span>{p.label}</span>
                  <button type="button" className="danger" disabled={blocked} onClick={() => askRemoval(p)}>
                    {t('删除')}
                  </button>
                </div>
              ))}
            </div>
          </details>
        )}
        {draft && (
          <div className="spread preset-actions">
            <small>{stale ? t('预设已在别处更改。另存草稿不含脚本和备用顺序。') : t('未保存')}</small>
            <div className="row">
              <button type="button" onClick={() => set(undefined)}>
                {t('还原')}
              </button>
              {!builtin && (
                <button className="primary" type="submit" disabled={cannotSave}>
                  {t('保存预设')}
                </button>
              )}
            </div>
          </div>
        )}
      </fieldset>
      {removal}
    </form>
  )
}
