import { faArrowDown, faArrowUp, faPencil, faPlus, faPowerOff, faXmark } from '@fortawesome/free-solid-svg-icons'
import { useId, useState } from 'react'
import { promptBlockLimit } from '../../../shared/prompt-exchange.ts'
import type { PromptReport } from '../../../src/prompt/compile.ts'
import type { Definition, Preset, PromptTrigger as Trigger } from '../../../src/prompt/preset.ts'
import type { PresetRef } from '../../../src/prompt/removal.ts'
import type { PanelProps } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Amount, Choice, Drawer, flip, roles, Toggle } from './controls.tsx'
import { BlockBudget, BlockExchange } from './PromptTools.tsx'

const names: Record<string, string> = {
  main: '主提示词',
  worldDefinition: '世界设定',
  worldInfoBefore: '前置世界书',
  personaDescription: '用户人设',
  groupMembers: '群成员',
  charDescription: '角色描述',
  charPersonality: '角色性格',
  scenario: '场景',
  enhanceDefinitions: '补充设定',
  nsfw: '辅助提示词',
  worldInfoAfter: '后置世界书',
  dialogueExamples: '对话示例',
  authorsNote: '作者注',
  charDepth: '角色深度提示',
  summary: '剧情摘要',
  chatHistory: '对话历史',
  follow: '接话',
  groupNudge: '群聊引导',
  continueNudge: '续写引导',
  jailbreak: '历史后指令',
  storyTime: '剧情时间',
  location: '地点',
}
const editable = new Set(['main', 'enhanceDefinitions', 'nsfw', 'follow', 'groupNudge', 'continueNudge', 'jailbreak'])
const triggers: Record<Trigger, string> = {
  ask: '普通回复',
  retry: '全部重试',
  regenerate: '重新生成',
  swipe: '生成新备选',
  quiet: '静默请求',
  follow: '接话',
  continue: '续写',
  impersonate: '代写',
  summarize: '摘要',
}

function revealEditor(node: HTMLElement | null) {
  node?.scrollIntoView({ block: 'nearest' })
}

export function PromptList({
  preset,
  update,
  props,
  source,
}: {
  props: PanelProps
  preset: Preset
  source: PresetRef
  update: (patch: Partial<Preset>) => void
}) {
  const t = useT()
  const confirm = useConfirm()
  const nameId = useId()
  const [selected, select] = useState('')
  const [measurement, measure] = useState<{ target: Preset; revision?: number; report: PromptReport }>()
  const active =
    measurement?.target === preset && measurement.revision === props.chat?.cursor.revision
      ? measurement.report
      : undefined
  const [drag, setDrag] = useState<number>()
  const { order, prompts } = preset
  const defs = new Map(prompts.map((p) => [p.identifier, p]))
  const current = defs.get(selected)
  const attached = new Set(order.map((slot) => slot.identifier))
  const detached = prompts.filter((p) => !attached.has(p.identifier))
  const name = (p: Definition) =>
    p.name || (Object.hasOwn(names, p.identifier) ? t(names[p.identifier]!) : p.identifier)
  function attach(p: Definition, isNew = false) {
    const next = [...order]
    const position = next.findIndex((s) => s.identifier === 'chatHistory')
    next.splice(position, 0, { identifier: p.identifier, enabled: true })
    update({ order: next, prompts: isNew ? [...prompts, p] : prompts })
    select(p.identifier)
  }
  function move(index: number, offset: number) {
    const next = [...order]
    next.splice(index + offset, 0, next.splice(index, 1)[0]!)
    update({ order: next })
  }
  const custom = current && !Object.hasOwn(names, current.identifier)
  function edit(patch: Partial<Definition>) {
    update({ prompts: prompts.map((p) => (p === current ? { ...p, ...patch } : p)) })
  }
  const editor = current && (
    <section className="stack prompt-editor">
      <div className="stack prompt-fields" ref={revealEditor}>
        <div className="spread">
          <label htmlFor={nameId}>{t('提示块名称')}</label>
          <IconButton icon={faXmark} label={t('关闭提示词编辑')} onClick={() => select('')} />
        </div>
        <input
          id={nameId}
          maxLength={160}
          value={current.name ?? name(current)}
          onChange={(e) => edit({ name: e.target.value })}
        />
        {(custom || editable.has(current.identifier)) && (
          <label className="field">
            {t('提示词内容')}
            <textarea
              rows={5}
              maxLength={40000}
              value={current.content}
              onChange={(e) => edit({ content: e.target.value })}
            />
          </label>
        )}
      </div>
      {!['authorsNote', 'charDepth', 'chatHistory'].includes(selected) && (
        <>
          <Choice label={t('消息角色')} options={roles} value={current.role} change={(role) => edit({ role })} />
          <Choice
            label={t('插入位置')}
            options={{ relative: '预设顺序', depth: '聊天历史内' }}
            value={current.depth === null ? 'relative' : 'depth'}
            change={(v) => edit({ depth: v === 'depth' ? 4 : null })}
          />
          {current.depth !== null && (
            <>
              <Amount label={t('深度')} value={current.depth} max={500} change={(depth) => edit({ depth })} />
              <Amount
                label={t('同深度顺序')}
                value={current.order}
                min={-100000}
                max={100000}
                change={(order) => edit({ order })}
              />
            </>
          )}
        </>
      )}
      {selected !== 'chatHistory' && (
        <>
          <strong>{t('触发场合')}</strong>
          <div className="row">
            {(Object.keys(triggers) as Trigger[]).map((k) => (
              <Toggle
                key={k}
                label={t(triggers[k])}
                value={current.triggers.includes(k)}
                change={() => edit({ triggers: flip(current.triggers, k) })}
              />
            ))}
          </div>
          <small>{t('不勾选表示不限制。')}</small>
        </>
      )}
      <Toggle
        label={t('锁定，禁止覆盖')}
        value={current.forbidOverrides}
        change={(forbidOverrides) => edit({ forbidOverrides })}
      />
      {custom && (
        <div className="row">
          <button
            type="button"
            disabled={prompts.length >= promptBlockLimit}
            onClick={() =>
              attach({ ...current, identifier: crypto.randomUUID(), name: `${name(current)} · ${t('副本')}` }, true)
            }
          >
            {t('复制提示块')}
          </button>
          <button
            type="button"
            onClick={() => {
              update({ order: order.filter((item) => item.identifier !== selected) })
              select('')
            }}
          >
            {t('移出顺序')}
          </button>
        </div>
      )}
      {custom && (
        <button
          className="danger"
          type="button"
          onClick={async () => {
            if (
              !(await confirm({
                title: `${t('移除此提示块')} · ${name(current)}`,
                message: `${preset.name}\n${t('从当前草稿移除此提示块，保存预设后生效。')}`,
                confirmLabel: t('移除'),
                danger: true,
              }))
            )
              return
            update({
              order: order.filter((p) => p.identifier !== selected),
              prompts: prompts.filter((p) => p !== current),
            })
            select('')
          }}
        >
          {t('移除此提示块')}
        </button>
      )}
    </section>
  )
  return (
    <Drawer title={t('提示词管理')}>
      <BlockBudget
        props={props}
        source={source}
        preset={preset}
        measured={(report) => measure({ target: preset, revision: props.chat?.cursor.revision, report })}
      />
      {active && (
        <small>
          {t('预计输入')} · {active.tokens} / {active.budget.available} tokens
        </small>
      )}
      <BlockExchange preset={preset} update={update} props={props} selected={selected} />
      <ol className="setting-entries prompt-entries">
        {order.map((s, i) => {
          const p = defs.get(s.identifier)!
          return (
            <li key={s.identifier}>
              <fieldset
                className="prompt-controls"
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData('text/plain', s.identifier)
                  setDrag(i)
                }}
                onDragEnd={() => setDrag(undefined)}
                onDragOver={(e) => {
                  if (drag !== undefined) e.preventDefault()
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  if (drag !== undefined) move(drag, i - drag)
                  setDrag(undefined)
                }}
              >
                <label className="prompt-power">
                  <input
                    type="checkbox"
                    aria-label={`${t('启用')} · ${name(p)}`}
                    checked={s.enabled}
                    disabled={s.identifier === 'chatHistory'}
                    onChange={() => update({ order: order.map((x) => (x === s ? { ...x, enabled: !x.enabled } : x)) })}
                  />
                  <Icon icon={faPowerOff} size={16} />
                </label>
                <button
                  type="button"
                  className="list-item"
                  aria-expanded={s.identifier === selected}
                  onClick={() => select(s.identifier === selected ? '' : s.identifier)}
                >
                  <span>{name(p)}</span>
                  {active && <small>{active.blockTokens[p.identifier] ?? 0} t</small>}
                  <Icon icon={faPencil} size={14} />
                </button>
                {[-1, 1].map((step) => (
                  <IconButton
                    key={step}
                    icon={step < 0 ? faArrowUp : faArrowDown}
                    size={14}
                    label={`${step < 0 ? t('上移') : t('下移')} · ${name(p)}`}
                    disabled={!order[i + step]}
                    onClick={() => move(i, step)}
                  />
                ))}
              </fieldset>
              {s.identifier === selected && editor}
            </li>
          )
        })}
      </ol>
      {detached.length > 0 && (
        <select aria-label={t('加入现有提示块')} value="" onChange={(e) => attach(defs.get(e.target.value)!)}>
          <option value="" disabled>
            {t('加入现有提示块')}
          </option>
          {detached.map((p) => (
            <option key={p.identifier} value={p.identifier}>
              {name(p)}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        disabled={prompts.length >= promptBlockLimit}
        onClick={() =>
          attach(
            {
              identifier: crypto.randomUUID(),
              name: t('新提示块'),
              role: 'system',
              depth: null,
              order: 100,
              content: '',
              triggers: [],
              forbidOverrides: false,
            },
            true,
          )
        }
      >
        <Icon icon={faPlus} /> {t('添加提示块')}
      </button>
    </Drawer>
  )
}
