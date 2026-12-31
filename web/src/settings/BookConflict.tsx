import { useState } from 'react'
import type { LoreEntry } from '../../../src/lore/store.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'

const labels = {
  title: '标题',
  name: '世界书名称',
  description: '说明',
  budget: '本书预算',
  content: '条目内容',
  enabled: '启用',
  constant: '常驻上下文',
  ignoreBudget: '忽略世界书预算',
  position: '插入位置',
  depth: '插入深度',
  role: '消息角色',
  outletName: '出口名称',
  priority: '优先级',
  insertionOrder: '插入顺序',
  probability: '概率（%）',
  keys: '关键词，每行一个',
  secondary: '辅助关键词，每行一个',
  logic: '辅助条件',
  useRegex: '关键词模式',
  caseSensitive: '区分大小写',
  matchWholeWords: '全词匹配',
  scanDepth: '扫描深度',
  vectorized: '向量匹配（需启用向量索引）',
  matchPersonaDescription: '扫描玩家人设',
  matchCharacterDescription: '扫描角色描述',
  matchCharacterPersonality: '扫描角色性格',
  matchCharacterDepthPrompt: '扫描角色深度提示',
  matchScenario: '扫描场景',
  matchCreatorNotes: '扫描作者备注',
  visibility: '可见范围',
  characterIds: '关联角色',
  personaId: '玩家人设',
  triggers: '触发场合',
  sticky: '持续',
  cooldown: '冷却',
  delay: '延迟',
  delayUntilRecursion: '递归延迟',
  excludeRecursion: '从递归扫描排除',
  preventRecursion: '阻止继续递归',
  group: '分组名称',
  groupWeight: '权重',
  groupOverride: '优先采用此条目',
  useGroupScoring: '分组评分',
} satisfies Record<keyof LoreEntry | 'name' | 'description' | 'budget', string>

type Fields = Partial<LoreEntry & { name: string; description: string; budget: string }>
type Choice = 'local' | 'latest'
const equal = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)

// Arrays are atomic. Combining two lists of filters can inadvertently change who sees the entry.
export function BookConflict<T extends Fields>({
  base,
  draft,
  latest,
  apply,
  disabled,
}: {
  base: T
  draft: T
  latest: T
  apply: (value: T) => void
  disabled: boolean
}) {
  const t = useT()
  const confirm = useConfirm()
  const [selected, choose] = useState<Record<string, Choice>>({})
  const merged = { ...latest }
  const conflicts: (keyof Fields)[] = []
  let dirty = false
  for (const key of Object.keys(draft) as (keyof Fields)[]) {
    if (equal(base[key], draft[key])) continue
    dirty = true
    if (!equal(base[key], latest[key]) && !equal(latest[key], draft[key])) {
      conflicts.push(key)
      if (selected[key] !== 'local') continue
    }
    Object.assign(merged, { [key]: draft[key] })
  }
  const display = (v: unknown) => (v == null || v === '' ? t('未设置') : typeof v === 'string' ? v : JSON.stringify(v))
  async function reload() {
    if (
      !dirty ||
      (await confirm({
        title: t('放弃当前草稿？'),
        message: t('加载最新版本会丢弃本地修改。'),
        confirmLabel: t('加载最新版本'),
        danger: true,
      }))
    )
      apply(latest)
  }
  return (
    <fieldset className="stack book-conflict" disabled={disabled}>
      <strong role="alert">{t('世界书已更新，草稿已保留。')}</strong>
      {dirty && (
        <small>
          {t(
            conflicts.length ? '请选择每处冲突保留的值。合并后仍需保存。' : '可以合并不同字段的修改。合并后仍需保存。',
          )}
        </small>
      )}
      {conflicts.map((key) => (
        <fieldset className="stack" key={key}>
          <legend>{t(labels[key])}</legend>
          {(['local', 'latest'] as const).map((choice) => (
            <label key={choice} className="book-choice">
              <input
                type="radio"
                name={`choice-${key}`}
                checked={selected[key] === choice}
                onChange={() => choose({ ...selected, [key]: choice })}
              />
              <span>{t(choice === 'local' ? '我的草稿' : '最新版本')}</span>
              <span className="book-description">{display((choice === 'local' ? draft : latest)[key])}</span>
            </label>
          ))}
        </fieldset>
      ))}
      <div className="row">
        <button type="button" onClick={reload}>
          {t('加载最新版本')}
        </button>
        {dirty && (
          <button type="button" disabled={conflicts.some((key) => !selected[key])} onClick={() => apply(merged)}>
            {t('合并到草稿')}
          </button>
        )}
      </div>
    </fieldset>
  )
}
