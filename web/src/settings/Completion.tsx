import { useState } from 'react'
import type { CompletionSettings } from '../../../src/prompt/generation.ts'
import type { Preset } from '../../../src/prompt/preset.ts'
import { useT } from '../i18n.ts'
import { Amount, Choice, Drawer, Toggle } from './controls.tsx'

type Props = { preset: Preset; update: (patch: Partial<Preset>) => void }
type Effort = NonNullable<CompletionSettings['reasoningEffort']>
const effortLabels = {
  auto: '自动',
  none: '关闭',
  min: 'min',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
} satisfies Record<Effort, string>

export function Reasoning({
  preset,
  update,
  levels,
  summary,
  reasoning,
  budget,
  output,
}: Props & {
  levels?: readonly string[]
  summary?: boolean
  reasoning?: boolean | null
  budget?: boolean
  output?: number
}) {
  const t = useT()
  const completion = preset.completion ?? {}
  const effort = completion.reasoningEffort ?? 'auto'
  const supported = (level: Effort) =>
    level === 'auto' || !levels || levels.includes(level) || (level === 'min' && levels.includes('minimal'))
  const set = (values: CompletionSettings) => update({ completion: { ...completion, ...values } })
  return (
    <>
      <label className="field">
        {t('推理强度')}
        <select
          value={effort}
          onChange={(e) => set({ reasoningEffort: e.target.value as Effort, reasoningMaxTokens: undefined })}
        >
          {(Object.keys(effortLabels) as Effort[]).map((level) => {
            if (level !== effort && (!supported(level) || (level === 'min' && !levels?.includes('min')))) return null
            return (
              <option key={level} value={level} disabled={!supported(level)}>
                {t(effortLabels[level])}
                {level !== 'auto' && level !== 'min' && ` (${level})`}
              </option>
            )
          })}
        </select>
      </label>
      {budget && (
        <Amount
          label={t('推理 Token 上限')}
          min={1}
          max={output === undefined ? 999999 : output - 1}
          value={completion.reasoningMaxTokens}
          placeholder={t('按推理强度')}
          note={t('填写上限后将替代推理强度。推理和正文共用最大回复额度。')}
          change={(reasoningMaxTokens) => set({ reasoningMaxTokens, reasoningEffort: undefined })}
        />
      )}
      {budget === false && completion.reasoningMaxTokens !== undefined && (
        <small role="status">
          {t('当前模型或连接未开放推理预算，本次不发送预设上限。')} {completion.reasoningMaxTokens}
          <button type="button" onClick={() => set({ reasoningMaxTokens: undefined })}>
            {t('清除推理上限')}
          </button>
        </small>
      )}
      {reasoning === null && effort !== 'auto' && (
        <small>{t('模型未声明支持的推理档位，按预设发送。可在连接的当前模型设置中指定或省略。')}</small>
      )}
      {!supported(effort) && (
        <small role="status">
          {effort === 'none'
            ? t('该模型不支持关闭推理，实际推理行为由上游决定。')
            : t('该模型不支持预设中的推理档位，可在预览提示词中查看实际请求。')}
        </small>
      )}
      {summary && effort !== 'none' && (
        <Choice
          label={t('请求推理摘要')}
          value={completion.showThoughts === undefined ? 'auto' : completion.showThoughts ? 'yes' : 'no'}
          options={{ auto: '自动', yes: '开启', no: '关闭' }}
          change={(v) => set({ showThoughts: v === 'auto' ? undefined : v === 'yes' })}
        />
      )}
    </>
  )
}

export function Completion({ preset, update }: Props) {
  const t = useT()
  const c = preset.completion ?? {}
  const set = (v: CompletionSettings) => update({ completion: { ...c, ...v } })
  const [word, setWord] = useState('')
  const [token, setToken] = useState('')
  const [bias, setBias] = useState('0')
  const valid = /^\d+$/.test(token) && bias !== '' && Number(bias) >= -100 && Number(bias) <= 100
  return (
    <Drawer title={t('补全请求')}>
      <Toggle
        label={t('仅本轮计算预设变量')}
        value={preset.temporaryVariables}
        change={(temporaryVariables) => update({ temporaryVariables })}
      />
      <small>{t('开启后，预设变量只在本轮有效。关闭后，仅已授权的会话可保存变量，其余会话仍按临时变量处理。')}</small>
      <small>{t('以下请求选项用于 OpenAI 兼容连接。')}</small>
      <Choice
        label={t('消息后处理')}
        value={c.processing ?? ''}
        options={{
          '': '无',
          merge: '合并同角色',
          merge_tools: '合并并保留工具',
          semi: '半严格',
          semi_tools: '半严格并保留工具',
          strict: '严格',
          strict_tools: '严格并保留工具',
          single: '单条用户消息',
          claude: 'Claude',
        }}
        change={(processing) => set({ processing })}
      />
      <Amount label={t('单次候选数')} value={c.n ?? 1} min={1} max={8} range={8} change={(n) => set({ n })} />
      {(c.n ?? 1) > 1 && (
        <small>{t('多候选可能增加费用。流式显示第一条，其余在生成完成后可切换。仅对普通世界无工具的单聊生效。')}</small>
      )}
      <label className="field">
        {t('独立预填的适用范围')}
        <select
          value={c.prefillScope ?? 'all'}
          onChange={(e) => set({ prefillScope: e.target.value === 'anthropic' ? 'anthropic' : 'all' })}
        >
          <option value="anthropic">{t('仅 Claude 原生接口')}</option>
          <option value="all">{t('所有接口')}</option>
        </select>
        <small>{t('仅控制助手与代写预填，不影响提示词列表中的 assistant 消息。')}</small>
      </label>
      <label className="field">
        {t('助手预填')}
        <textarea rows={2} value={c.prefill ?? ''} onChange={(e) => set({ prefill: e.target.value })} />
      </label>
      <label className="field">
        {t('代写预填')}
        <textarea
          rows={2}
          value={c.impersonationPrefill ?? ''}
          onChange={(e) => set({ impersonationPrefill: e.target.value })}
        />
      </label>
      <Toggle
        label={t('续写时使用上一条回复预填')}
        value={!!c.continuePrefill}
        change={(continuePrefill) => set({ continuePrefill })}
      />
      <label className="field">
        {t('续写分隔符')}
        <select
          value={JSON.stringify(c.continuePostfix ?? '')}
          onChange={(e) => set({ continuePostfix: JSON.parse(e.target.value) })}
        >
          {['', ' ', '\n', '\n\n'].map((s, i) => (
            <option key={s} value={JSON.stringify(s)}>
              {t(['无', '空格', '换行', '空行'][i]!)}
            </option>
          ))}
        </select>
      </label>
      <Toggle
        label={t('保留生成时的提示词正文')}
        value={preset.keepPrompt}
        change={(keepPrompt) => update({ keepPrompt })}
      />
      <small>{t('默认只保存分块统计。开启后首轮提示词文本将随回复保存在聊天库，可能包含私密设定。')}</small>
      <details>
        <summary>Logit Bias</summary>
        <div className="stack">
          {c.biasName && (
            <small>
              {c.biasName} · {c.biasTerms?.length ?? 0} {t('文本偏置')}
            </small>
          )}
          {c.biasTerms?.map((v, i) => (
            <div key={i} className="spread">
              <code>
                {v.text} · {v.value}
              </code>
              <button type="button" onClick={() => set({ biasTerms: c.biasTerms?.filter((_, j) => j !== i) })}>
                {t('删除')}
              </button>
            </div>
          ))}
          <label className="field">
            {t('文本偏置')}
            <input maxLength={512} value={word} onChange={(e) => setWord(e.target.value)} />
          </label>
          <small>{t('文本使用本地分词器，实际模型的词表可能不同。')}</small>
          <button
            type="button"
            disabled={!word || !bias || Number(bias) < -100 || Number(bias) > 100 || (c.biasTerms?.length ?? 0) >= 256}
            onClick={() => {
              set({
                biasName: c.biasName ?? 'Custom',
                biasTerms: [...(c.biasTerms ?? []), { text: word, value: Number(bias) }],
              })
              setWord('')
            }}
          >
            {t('添加文本偏置')}
          </button>
          <small>{t('按模型的 Token ID 调整偏好，范围 −100 到 100。')}</small>
          {Object.entries(c.logitBias ?? {}).map(([k, v]) => (
            <div key={k} className="spread">
              <span>
                {k} · {v}
              </span>
              <button
                type="button"
                onClick={() => {
                  const next = { ...c.logitBias }
                  delete next[k]
                  set({ logitBias: next })
                }}
              >
                {t('删除')}
              </button>
            </div>
          ))}
          <div className="model-pair">
            <label className="field">
              Token ID
              <input inputMode="numeric" maxLength={12} value={token} onChange={(e) => setToken(e.target.value)} />
            </label>
            <label className="field">
              {t('偏置')}
              <input
                type="number"
                min={-100}
                max={100}
                step="any"
                value={bias}
                onChange={(e) => setBias(e.target.value)}
              />
            </label>
          </div>
          <button
            type="button"
            disabled={!valid}
            onClick={() => {
              set({ logitBias: { ...c.logitBias, [token]: Number(bias) } })
              setToken('')
            }}
          >
            {t('添加或替换')}
          </button>
        </div>
      </details>
    </Drawer>
  )
}
