import { useState } from 'react'
import type { CompletionSettings } from '../../../src/prompt/generation.ts'
import type { Preset } from '../../../src/prompt/preset.ts'
import { useT } from '../i18n.ts'
import { Amount, Choice, Drawer, Toggle } from './controls.tsx'

type Props = { preset: Preset; update: (patch: Partial<Preset>) => void }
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
      <small>{t('预设块按顺序读写临时变量，当前角色的提示词组装完即清除。不会开启会话写入或授权工具。')}</small>
      <small>{t('以下请求选项用于 OpenAI 兼容连接。界面逐段显示可单独设置。')}</small>
      <Toggle label={t('向服务端请求流式响应')} value={c.stream ?? true} change={(stream) => set({ stream })} />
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
      {(c.n ?? 1) > 1 && <small>{t('多候选使用非流式请求，可能增加费用。仅对普通世界无工具的单聊生效。')}</small>}
      <Choice
        label={t('推理强度')}
        value={c.reasoningEffort ?? 'auto'}
        options={{
          auto: '自动',
          none: 'none',
          min: 'min',
          minimal: 'minimal',
          low: 'low',
          medium: 'medium',
          high: 'high',
          xhigh: 'xhigh',
          max: 'max',
        }}
        change={(reasoningEffort) => set({ reasoningEffort })}
      />
      <Choice
        label={t('请求推理摘要')}
        value={c.showThoughts === undefined ? 'auto' : c.showThoughts ? 'yes' : 'no'}
        options={{ auto: '自动', yes: '开启', no: '关闭' }}
        change={(v) => set({ showThoughts: v === 'auto' ? undefined : v === 'yes' })}
      />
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
      {c.continuePrefill && (
        <label className="field">
          {t('续写分隔符')}
          <select
            value={JSON.stringify(c.continuePostfix ?? ' ')}
            onChange={(e) => set({ continuePostfix: JSON.parse(e.target.value) })}
          >
            {['', ' ', '\n', '\n\n'].map((s, i) => (
              <option key={s} value={JSON.stringify(s)}>
                {t(['无', '空格', '换行', '空行'][i]!)}
              </option>
            ))}
          </select>
        </label>
      )}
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
