import { useState } from 'react'
import { maxEffectDuration, maxEntryLength } from '../../../shared/lorebook.ts'
import type { LoreEntry } from '../../../src/lore/store.ts'
import type { World } from '../api.ts'
import { useT } from '../i18n.ts'
import { Amount, Choice, Drawer, flip, roles, Toggle } from './controls.tsx'
import { VisibilityRules } from './LoreVisibility.tsx'

const positions = {
  before: '角色定义前',
  after: '角色定义后',
  noteBefore: '作者注前',
  noteAfter: '作者注后',
  depth: '聊天历史内',
  exampleBefore: '示例对话前',
  exampleAfter: '示例对话后',
  outlet: '指定出口',
}
const events: Record<string, string> = {
  normal: '正常发言与接话',
  swipe: '切换备选',
  regenerate: '重新生成',
  continue: '续写',
  impersonate: '代写',
  quiet: '摘要',
}
const inheritance = { '': '跟随预设', true: '是', false: '否' }

type EntryProps = {
  mapped?: boolean
  entry: Partial<LoreEntry>
  world: World
  edit: (patch: Partial<LoreEntry>) => void
}
function Scope({ entry: e, world, edit }: EntryProps) {
  const t = useT()
  const [filter, set] = useState('')
  const { cast } = world
  const ids = e.characterIds ?? []
  const missing = [...new Set([...ids, ...(e.personaId ? [e.personaId] : [])])].filter(
    (id) => !cast.some((p) => p.id === id),
  )
  const names = new Set<string>()
  const duplicates = new Set<string>()
  for (const p of cast) {
    if (names.has(p.name)) duplicates.add(p.name)
    names.add(p.name)
  }
  const label = (p: World['cast'][number]) => (duplicates.has(p.name) ? `${p.name} · ${p.id.slice(0, 6)}` : p.name)
  return (
    <>
      <label className="field">
        {t('玩家人设')}
        <select value={e.personaId ?? ''} onChange={(ev) => edit({ personaId: ev.target.value || undefined })}>
          <option value="">{t('不限制')}</option>
          {missing.map((id) => (
            <option key={id} value={id} disabled>
              {id}
            </option>
          ))}
          {cast.map((p) => (
            <option key={p.id} value={p.id}>
              {label(p)}
            </option>
          ))}
        </select>
      </label>
      <small>{t('仅勾选的角色可见。未勾选时对所有角色可见。')}</small>
      {cast.length > 12 && (
        <input
          type="search"
          aria-label={t('搜索角色')}
          value={filter}
          onChange={(ev) => set(ev.target.value)}
          placeholder={t('搜索角色')}
        />
      )}
      {missing
        .filter((id) => ids.includes(id))
        .map((id) => (
          <Toggle key={id} label={id} value change={() => edit({ characterIds: flip(ids, id) })} />
        ))}
      {cast
        .filter((p) => p.name.toLowerCase().includes(filter.trim().toLowerCase()))
        .map((p) => (
          <Toggle
            key={p.id}
            label={label(p)}
            value={ids.includes(p.id)}
            change={() => edit({ characterIds: flip(ids, p.id) })}
          />
        ))}
    </>
  )
}

export function EntryFields({ entry: e, world, edit, mapped }: EntryProps) {
  const t = useT()
  const { position = 'before', triggers = [] } = e
  function check(key: keyof LoreEntry, label: string) {
    return <Toggle label={t(label)} value={e[key] === true} change={(value) => edit({ [key]: value })} />
  }
  function inherit(key: 'matchWholeWords' | 'caseSensitive' | 'useGroupScoring', label: string) {
    const value = e[key]
    return (
      <Choice
        label={t(label)}
        options={inheritance}
        value={value == null ? '' : value ? 'true' : 'false'}
        change={(v) => edit({ [key]: v === '' ? undefined : v === 'true' })}
      />
    )
  }
  function number(
    key: keyof LoreEntry,
    label: string,
    placeholder: number | string,
    max?: number,
    min = 0,
    fractional = false,
  ) {
    const value = e[key]
    return (
      <Amount
        label={t(label)}
        value={typeof value === 'number' ? value : undefined}
        placeholder={String(placeholder)}
        max={max}
        min={min}
        step={fractional ? 'any' : '1'}
        change={(value) => edit({ [key]: value })}
      />
    )
  }
  function keywords(key: 'keys' | 'secondary', label: string) {
    return (
      <label className="field">
        {t(label)}
        <textarea
          rows={2}
          value={e[key]?.join('\n') ?? ''}
          onChange={(ev) => edit({ [key]: ev.target.value.split('\n') })}
        />
      </label>
    )
  }
  return (
    <>
      <label className="field">
        {t('标题')}
        <input type="text" value={e.title ?? ''} maxLength={120} onChange={(ev) => edit({ title: ev.target.value })} />
      </label>
      <div className="row">
        {check('enabled', '启用')}
        {check('constant', '常驻上下文')}
        {check('ignoreBudget', '忽略世界书预算')}
      </div>
      <div className="lore-properties">
        <Choice label={t('插入位置')} value={position} options={positions} change={(position) => edit({ position })} />
        {position === 'depth' && (
          <>
            {number('depth', '插入深度', 4, 1000)}
            <Choice
              label={t('消息角色')}
              value={e.role ?? 'system'}
              options={roles}
              change={(role) => edit({ role })}
            />
          </>
        )}
        {position === 'outlet' && (
          <label className="field">
            {t('出口名称')}
            <input
              required
              maxLength={128}
              value={e.outletName ?? ''}
              onChange={(ev) => edit({ outletName: ev.target.value })}
            />
          </label>
        )}
        {number('priority', '优先级', 100, 1000000, -1000000)}
        {number('insertionOrder', '插入顺序', e.priority ?? 100, 1000000, -1000000)}
        {number('probability', '概率（%）', 100, 100, 0, true)}
      </div>
      {!e.constant && keywords('keys', '关键词，每行一个')}
      {!e.constant && !e.vectorized && !e.keys?.some((k) => k.trim()) && (
        <small>{t('没有关键词时不会按文本激活。')}</small>
      )}
      <label className="field">
        {t('条目内容')}
        <textarea
          rows={5}
          required
          maxLength={maxEntryLength}
          value={e.content ?? ''}
          onChange={(ev) => edit({ content: ev.target.value })}
        />
      </label>
      {!e.constant && (
        <Drawer title={t('关键词匹配')}>
          <Choice
            label={t('关键词模式')}
            options={{ auto: '自动识别', literal: '纯文本', regex: '正则表达式' }}
            value={e.useRegex === undefined ? 'auto' : e.useRegex ? 'regex' : 'literal'}
            change={(mode) => edit({ useRegex: mode === 'auto' ? undefined : mode === 'regex' })}
          />
          {e.useRegex ? <small>{t('正则模式只匹配主关键词。')}</small> : keywords('secondary', '辅助关键词，每行一个')}
          <Choice
            label={t('辅助条件')}
            value={e.logic ?? 'any'}
            options={{ any: '任一命中', all: '全部命中', none: '全部未命中', notAll: '至少一项未命中' }}
            change={(logic) => edit({ logic })}
          />
          <div className="lore-properties">
            {inherit('caseSensitive', '区分大小写')}
            {inherit('matchWholeWords', '全词匹配')}
            {number('scanDepth', '扫描深度', t('跟随预设'), 1000)}
          </div>
          {check('vectorized', '向量匹配（需启用向量索引）')}
          {check('matchPersonaDescription', '扫描玩家人设')}
          {check('matchCharacterDescription', '扫描角色描述')}
          {check('matchCharacterPersonality', '扫描角色性格')}
          {check('matchCharacterDepthPrompt', '扫描角色深度提示')}
          {check('matchScenario', '扫描场景')}
          {check('matchCreatorNotes', '扫描作者备注')}
        </Drawer>
      )}
      <Drawer title={t('可见范围')}>
        <Scope entry={e} world={world} edit={edit} />
        {mapped ? (
          <small>{t('原卡的可见范围由「来源与映射」管理。')}</small>
        ) : (
          <VisibilityRules world={world} rules={e.visibility ?? []} change={(visibility) => edit({ visibility })} />
        )}
      </Drawer>
      <Drawer title={t('触发场合')}>
        <small>{t('不勾选表示不限制。')}</small>
        {[...new Set([...Object.keys(events), ...triggers])].map((key) => (
          <Toggle
            key={key}
            label={Object.hasOwn(events, key) ? t(events[key]!) : key}
            value={triggers.includes(key)}
            change={() => edit({ triggers: flip(triggers, key) })}
          />
        ))}
      </Drawer>
      <Drawer title={t('时效与递归')}>
        <div className="lore-properties">
          {number('sticky', '持续', 0, maxEffectDuration)}
          {number('cooldown', '冷却', 0, maxEffectDuration)}
          {number('delay', '延迟', 0, maxEffectDuration)}
          {number('delayUntilRecursion', '递归延迟', 0)}
        </div>
        {check('excludeRecursion', '从递归扫描排除')}
        {check('preventRecursion', '阻止继续递归')}
      </Drawer>
      <Drawer title={t('互斥组')}>
        <label className="field">
          {t('分组名称')}
          <input value={e.group ?? ''} maxLength={1000} onChange={(ev) => edit({ group: ev.target.value })} />
        </label>
        {number('groupWeight', '权重', 100, 1000000, 0, true)}
        {check('groupOverride', '优先采用此条目')}
        {inherit('useGroupScoring', '分组评分')}
      </Drawer>
    </>
  )
}
