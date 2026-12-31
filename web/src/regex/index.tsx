import { faChevronDown, faChevronUp } from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { messageDocuments } from '../../../shared/message-markup.ts'
import { type CardRuleSet, type PresetRuleSet, type RegexRule, type RuleSet, ruleLimit } from '../../../shared/regex.ts'
import type { TavernRegex } from '../../../src/plugins/sdk/index.js'
import { chatPath, type PanelProps, request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Choice, Toggle } from '../settings/controls.tsx'
import './rules.css'

const macroModes = ['原样匹配', '直接替换宏', '转义后替换宏'] as const
const scopes = { display: '仅显示', context: '模型上下文' }
const cardScopes = { ...scopes, both: '显示和模型上下文' }
const roles = {
  both: '玩家和角色',
  user: '玩家消息',
  assistant: '角色消息',
  command: '命令文本',
  world: '世界书条目',
  reasoning: '公开推理片段',
}
const problems = {
  interactive: '包含交互脚本，无法在此运行。',
  invalid: '规则格式或表达式无效。',
  placement: '该规则没有可用的执行位置。',
  macro: '包含不支持的宏。',
  limit: '规则超出长度或数量限制。',
}
const empty: RegexRule = {
  name: '',
  pattern: '',
  flags: 'g',
  replacement: '',
  scope: 'display',
  role: 'both',
  priority: 100,
  enabled: true,
}

export function RegexRules(props: PanelProps) {
  if (!props.chat) return null
  const path = `${chatPath(props.chat)}/regex`
  return <Rules key={path} path={path} props={props} />
}

function CardRules({
  card,
  single,
  disabled,
  save,
}: {
  card: CardRuleSet | PresetRuleSet
  single: boolean
  disabled: boolean
  save: (enabled: number[] | null) => void
}) {
  const t = useT()
  const [open, expand] = useState(single)
  const [selected, inspect] = useState<number>()
  const [query, search] = useState('')
  const preset = 'presetId' in card ? card : undefined
  const conflicts = new Set(preset?.conflicts)
  const filter = query.trim().toLowerCase()
  const visible = filter ? card.rules.filter((r) => r.name.toLowerCase().includes(filter)) : card.rules
  const allowed = card.rules.filter((r) => !r.problem)
  const active = allowed.filter((r) => r.enabled)
  const defaults = allowed.filter((r) => r.defaultEnabled)
  function apply(rules: typeof allowed) {
    save(rules.map((r) => r.index))
  }
  return (
    <details className="regex-card" open={open} onToggle={(e) => expand(e.currentTarget.open)}>
      <summary>
        <span>{card.name}</span>
        <small>
          {t('已选规则')} {active.length} / {card.rules.length}
        </small>
      </summary>
      {open && (
        <div className="stack">
          {preset && (
            <small>
              {t('规则来源')} ·{' '}
              {preset.source === 'regex_scripts' ? 'extensions.regex_scripts' : 'SPreset.RegexBinding'}
              {conflicts.size > 0 && (
                <>
                  <br />
                  {t('开关冲突')} × {conflicts.size} · {t('采用标准预设的开关，同一规则只运行一次。')}
                </>
              )}
            </small>
          )}
          <div className="row">
            <button
              type="button"
              disabled={
                disabled ||
                (preset
                  ? preset.mode === 'default'
                  : !defaults.length || allowed.every((r) => r.defaultEnabled === r.enabled))
              }
              onClick={() => (preset ? save(null) : apply(defaults))}
            >
              {t(preset ? '恢复跟随预设' : '按原卡启用')}
            </button>
            <button type="button" disabled={disabled || !active.length} onClick={() => apply([])}>
              {t('全部停用')}
            </button>
          </div>
          {card.truncated > 0 && (
            <small>
              {t('超出上限，未加载的规则')} · {card.truncated}
            </small>
          )}
          {card.rules.length > 8 && (
            <input
              type="search"
              aria-label={`${t('搜索规则')} · ${card.name}`}
              placeholder={t('搜索规则')}
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          )}
          {filter && !visible.length && <small>{t('没有匹配的规则。')}</small>}
          {visible.map((rule) => (
            <div className="regex-entry" key={rule.index}>
              <button
                type="button"
                className="list-item"
                aria-expanded={selected === rule.index}
                onClick={() => inspect(selected === rule.index ? undefined : rule.index)}
              >
                <span>
                  {rule.name}
                  <br />
                  <small>
                    {rule.problem
                      ? t(problems[rule.problem])
                      : `${t(cardScopes[rule.scope])} · ${rule.sources.map((source) => t(roles[source])).join(' / ')}`}
                    {rule.worldSkipped && ` · ${t('世界书只执行开启 promptOnly 的规则。')}`}
                    {rule.partial && !rule.problem && !rule.worldSkipped && ` · ${t('仅在支持的位置生效')}`}
                    {!rule.defaultEnabled && !rule.problem && ` · ${t(preset ? '预设已停用' : '原卡已停用')}`}
                    {rule.richText &&
                      ` · ${t(messageDocuments(rule.replacement).some((p) => p.interactive) ? '交互消息' : '静态富文本')}`}
                    {conflicts.has(rule.index) && ` · ${t('开关冲突')}`}
                  </small>
                </span>
                <Icon icon={selected === rule.index ? faChevronUp : faChevronDown} size={13} />
              </button>
              <input
                type="checkbox"
                aria-label={`${t('启用规则')} · ${card.name} · ${rule.name}`}
                checked={rule.enabled}
                disabled={disabled || !!rule.problem}
                onChange={() => apply(allowed.filter((r) => (r.index === rule.index ? !r.enabled : r.enabled)))}
              />
              {selected === rule.index && (
                <div className="stack">
                  <small>
                    {t('消息深度')} · {rule.minDepth ?? 0} – {rule.maxDepth ?? '∞'}
                  </small>
                  <small>
                    {t('匹配表达式')} · {t(macroModes[rule.substituteRegex ?? 0])}
                  </small>
                  <code>{rule.pattern}</code>
                  <small>{t('替换为')}</small>
                  <code>{rule.replacement || t('空字符串')}</code>
                  {rule.trimStrings?.length ? (
                    <>
                      <small>{t('从捕获内容中移除')}</small>
                      <code>{JSON.stringify(rule.trimStrings)}</code>
                    </>
                  ) : null}
                  {rule.runOnEdit !== undefined && (
                    <small>
                      {t('原预设的编辑触发标记')} · {String(rule.runOnEdit)}
                      <br />
                      {t('编辑触发标记只影响源文本规则。显示和上下文规则始终按当前配置执行，消息原文不变。')}
                    </small>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </details>
  )
}

type Draft = { id?: string; revision: number; rule: RegexRule }
function Rules({ path, props }: { path: string; props: PanelProps }) {
  const t = useT()
  const confirm = useConfirm()
  const cache = useQueryClient()
  const { data, error } = useData<RuleSet>(path)
  const global = useData<{ revision: number; rules: TavernRegex[] }>('/regex/global')
  const { pending, run } = useAction(props, 'regex', 'chat')
  const [draft, set] = useState<Draft>()
  if (error) return <small role="alert">{error.message || t('加载正则规则失败。')}</small>
  if (!data) return <small>{t('加载中…')}</small>
  const { rules, revision, cards = [], preset } = data
  const disabled = pending || props.busy
  function saveGlobal(rules: TavernRegex[]) {
    run(async () => {
      await request('/regex/global', 'PUT', { revision: global.data!.revision, rules })
    }, t('规则已保存'))
  }
  function commit(url: string, method: 'POST' | 'PUT' | 'DELETE', body: unknown) {
    run(
      async () => {
        const saved = await request<RuleSet>(url, method, body)
        cache.setQueryData([path], saved)
        set(undefined)
      },
      method === 'DELETE' ? t('规则已删除') : t('规则已保存'),
    )
  }
  function save({ id, revision, rule }: Draft, remove = false) {
    commit(
      id ? `${path}/${id}` : path,
      remove ? 'DELETE' : id ? 'PUT' : 'POST',
      remove ? { revision } : { revision, rule },
    )
  }
  if (!draft)
    return (
      <div className="stack">
        <Toggle
          label={t('启用本会话正则')}
          value={!data.paused}
          disabled={disabled}
          change={(enabled) => commit(`${path}/status`, 'PUT', { revision, paused: !enabled })}
        />
        <small>
          {t(
            data.paused
              ? '正则已暂停。已选规则会保留，重新开启后生效。'
              : '先处理源文本，再处理显示或上下文。每阶段按账号全局、会话、预设、角色卡顺序执行。',
          )}
        </small>
        {global.error && <small role="alert">{global.error.message}</small>}
        {global.data?.rules.length ? (
          <details className="regex-card">
            <summary>
              {t('账号全局正则')} · {global.data.rules.length}
            </summary>
            <small>{t('这些规则适用于此账号的所有会话。')}</small>
            {global.data.rules.map((r) => (
              <div key={r.id}>
                <Toggle
                  label={r.script_name}
                  value={r.enabled}
                  disabled={disabled}
                  change={(enabled) =>
                    saveGlobal(global.data!.rules.map((rule) => (rule.id === r.id ? { ...rule, enabled } : rule)))
                  }
                />
                <details>
                  <summary>{t('查看规则')}</summary>
                  <pre>
                    {r.find_regex} → {r.replace_string}
                  </pre>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={async () => {
                      if (
                        await confirm({
                          title: t('删除正则规则'),
                          message: t('这些规则适用于此账号的所有会话。'),
                          danger: true,
                          confirmLabel: t('删除'),
                        })
                      )
                        saveGlobal(global.data!.rules.filter((rule) => rule.id !== r.id))
                    }}
                  >
                    {t('删除')}
                  </button>
                </details>
              </div>
            ))}
          </details>
        ) : null}
        <hr />
        <strong>{t('预设正则')}</strong>
        {preset ? (
          <>
            <small>
              {t(
                preset.mode === 'default'
                  ? '正在跟随预设。修改开关只影响当前会话。'
                  : preset.mode === 'custom'
                    ? '本会话使用自定义开关。'
                    : '预设规则已变更，原选择已暂停。请重新选择或恢复跟随预设。',
              )}
            </small>
            <CardRules
              key={`${preset.presetId}/${preset.fingerprint}`}
              card={preset}
              single
              disabled={disabled}
              save={(enabled) =>
                commit(`${path}/presets/${preset.presetId}`, 'PUT', {
                  revision,
                  fingerprint: preset.fingerprint,
                  enabled,
                })
              }
            />
          </>
        ) : (
          <small>{t('当前预设没有内置正则。')}</small>
        )}
        <hr />
        {cards.length > 0 && (
          <>
            <strong>{t('角色卡正则')}</strong>
            <small>{t('在本会话启用后生效，不改写消息原文或角色卡。')}</small>
            {cards.map((card) => (
              <CardRules
                key={card.characterId}
                card={card}
                single={cards.length === 1}
                disabled={disabled}
                save={(enabled) =>
                  commit(`${path}/cards/${card.characterId}`, 'PUT', {
                    revision,
                    fingerprint: card.fingerprint,
                    enabled,
                  })
                }
              />
            ))}
            <hr />
          </>
        )}
        <strong>{t('会话规则')}</strong>
        <small>{t('仅作用于本会话，按数字从小到大执行。编辑、复制和导出始终使用原文。')}</small>
        <div className="spread">
          <button
            type="button"
            className="primary"
            disabled={disabled || rules.length >= ruleLimit}
            onClick={() => set({ revision, rule: empty })}
          >
            {t('新建规则')}
          </button>
          <small>
            {rules.length} / {ruleLimit}
          </small>
        </div>
        {rules.map(({ id, ...rule }) => (
          <div key={id} className="regex-entry">
            <button type="button" className="list-item" disabled={pending} onClick={() => set({ id, revision, rule })}>
              <span>
                {rule.priority} · {rule.name}
                <br />
                <small>
                  {t(scopes[rule.scope])} · {t(roles[rule.role])}
                </small>
              </span>
            </button>
            <input
              type="checkbox"
              aria-label={`${t('启用规则')} · ${rule.name}`}
              checked={rule.enabled}
              disabled={disabled}
              onChange={(e) => save({ id, revision, rule: { ...rule, enabled: e.target.checked } })}
            />
          </div>
        ))}
      </div>
    )
  const { rule } = draft
  const update = (patch: Partial<RegexRule>) => set({ ...draft, rule: { ...rule, ...patch } })
  const stale = draft.revision !== revision
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        save(draft)
      }}
    >
      <div className="spread">
        <button type="button" disabled={pending} onClick={() => set(undefined)}>
          {t('取消')}
        </button>
        <button type="submit" className="primary" disabled={disabled || stale || !rule.name.trim() || !rule.pattern}>
          {t('保存')}
        </button>
      </div>
      {stale && <small role="alert">{t('规则已在别处修改，请取消后重新打开。')}</small>}
      <fieldset className="stack" disabled={pending}>
        <label className="field">
          {t('规则名称')}
          <input value={rule.name} required maxLength={80} onChange={(e) => update({ name: e.target.value })} />
        </label>
        {rule.role === 'world' ? (
          <label className="field">
            {t('应用位置')}
            <select disabled value="context">
              <option value="context">{t(scopes.context)}</option>
            </select>
          </label>
        ) : (
          <Choice label={t('应用位置')} options={scopes} value={rule.scope} change={(scope) => update({ scope })} />
        )}
        <Choice
          label={t('消息来源')}
          options={roles}
          value={rule.role}
          change={(role) => update({ role, scope: role === 'world' ? 'context' : rule.scope })}
        />
        {rule.role === 'world' && <small>{t('只处理已激活的条目。仅按深度插入的条目受深度限制。')}</small>}
        {rule.role === 'command' && (
          <small>{t('处理旁白、手写角色台词和批注。/ask 先应用命令规则，再应用玩家规则。批注只用于显示。')}</small>
        )}
        {rule.role === 'reasoning' && (
          <small>{t('处理公开回复的 <think>、<reasoning> 片段和独立公开推理。独立内容仅供显示。')}</small>
        )}
        <div className="regex-options">
          {(['minDepth', 'maxDepth'] as const).map((key) => (
            <label key={key} className="field">
              {t(key === 'minDepth' ? '最小深度' : '最大深度')}
              <input
                type="number"
                min={0}
                max={10000}
                placeholder={t('不限')}
                value={rule[key] ?? ''}
                onChange={(e) => update({ [key]: e.target.value === '' ? undefined : Number(e.target.value) })}
              />
            </label>
          ))}
        </div>
        <label className="field">
          {t('匹配表达式')}
          <textarea
            rows={2}
            value={rule.pattern}
            required
            maxLength={512}
            spellCheck={false}
            onChange={(e) => update({ pattern: e.target.value })}
          />
        </label>
        <small>{t('直接输入表达式，不加两侧斜杠。标志可用 g、i、m、s、u。')}</small>
        <label className="field">
          {t('匹配表达式中的宏')}
          <select
            value={rule.substituteRegex ?? 0}
            onChange={(e) => update({ substituteRegex: Number(e.target.value) as RegexRule['substituteRegex'] })}
          >
            {macroModes.map((mode, i) => (
              <option key={mode} value={i}>
                {t(mode)}
              </option>
            ))}
          </select>
        </label>
        <small>{t('转义后替换宏时，名字中的括号和加号等按普通文字匹配。')}</small>
        <div className="regex-options">
          <label className="field">
            {t('匹配标志')}
            <input value={rule.flags} maxLength={5} onChange={(e) => update({ flags: e.target.value })} />
          </label>
          <label className="field">
            {t('执行顺序')}
            <input
              type="number"
              required
              min={0}
              max={999}
              defaultValue={rule.priority}
              onChange={(e) => update({ priority: Number(e.target.value) })}
            />
          </label>
        </div>
        <label className="field">
          {t('替换为')}
          <textarea
            rows={3}
            value={rule.replacement}
            maxLength={4000}
            onChange={(e) => update({ replacement: e.target.value })}
          />
        </label>
        <small>
          {t('用 {{match}}、$0 或 $& 引用整个匹配，$1 或 $<name> 引用分组。$$ 表示美元符号。留空删除匹配部分。')}
        </small>
        <small>{t('替换文本自动展开只读宏，例如 {{char}}、{{user}} 和 {{getvar::天气}}。')}</small>
        <Toggle label={t('启用规则')} value={rule.enabled} change={(enabled) => update({ enabled })} />
        {draft.id && (
          <button
            type="button"
            className="danger"
            disabled={disabled || stale}
            onClick={async () => {
              const name = rules.find((r) => r.id === draft.id)!.name
              if (
                await confirm({
                  title: `${t('删除正则规则')} · ${name}`,
                  message: t('仅删除本会话的规则，保留消息原文。'),
                  confirmLabel: t('删除'),
                  danger: true,
                })
              )
                save(draft, true)
            }}
          >
            {t('删除')}
          </button>
        )}
      </fieldset>
    </form>
  )
}
