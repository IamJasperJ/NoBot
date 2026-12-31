import { faTriangleExclamation } from '@fortawesome/free-solid-svg-icons'
import type { ReactNode } from 'react'
import { maxStopLength, maxStopSequences } from '../../../shared/stops.ts'
import type { Preset } from '../../../src/prompt/preset.ts'
import { Icon } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Choice, Toggle } from './controls.tsx'

type Editor = { preset: Preset; update: (values: Partial<Preset>) => void }

const context = {
  newChat: '单聊开场标记',
  newGroupChat: '群聊开场标记',
  newExampleChat: '示例开场标记',
  personality: '性格格式',
  scenario: '场景格式',
  worldInfo: '世界书格式',
}
const instructions = {
  impersonation: '代写指令',
  summary: '摘要指令',
}

export function Templates({
  preset,
  update,
  fields = { ...context, ...instructions },
}: Editor & { fields?: Partial<Record<keyof Preset['formats'], string>> }) {
  const t = useT()
  const keys = Object.keys(fields) as (keyof Preset['formats'])[]
  return keys.map((key) => (
    <label className="field" key={key}>
      {t(fields[key]!)}
      <textarea
        value={preset.formats[key]}
        rows={Object.hasOwn(instructions, key) ? 4 : 2}
        maxLength={40000}
        onChange={(e) => update({ formats: { ...preset.formats, [key]: e.target.value } })}
      />
    </label>
  ))
}

export function MessageFields({ preset, update }: Editor) {
  const t = useT()
  return (
    <>
      <Choice
        label={t('系统消息格式')}
        value={preset.messageMode}
        options={{ auto: '按接口自动选择', preserve: '保留消息角色', singleSystem: '仅首条使用 system' }}
        change={(messageMode) => update({ messageMode })}
      />
      {preset.messageMode === 'singleSystem' ? (
        <small>{t('合并开头的系统消息，后续系统指令以用户身份发送。')}</small>
      ) : (
        <Toggle
          label={t('保留角色时合并相邻的系统消息')}
          value={preset.squashSystemMessages}
          change={(squashSystemMessages) => update({ squashSystemMessages })}
        />
      )}
    </>
  )
}

export function CharacterFields({ preset, update }: Editor) {
  const t = useT()
  return (
    <>
      <Choice
        label={t('历史署名')}
        value={preset.names}
        options={{ default: '自动', content: '写进正文', completion: '使用 API 的 name 字段', none: '隐藏' }}
        change={(names) => update({ names })}
      />
      <Choice
        label={t('群聊资料')}
        value={preset.groupMode}
        options={{ swap: '当前发言者', join: '合并资料' }}
        change={(groupMode) => update({ groupMode })}
      />
      <Toggle
        label={t('包含静音角色')}
        value={preset.includeMuted}
        change={(includeMuted) => update({ includeMuted })}
      />
      <Toggle
        label={t('优先使用角色卡主提示')}
        value={preset.preferCardPrompt}
        change={(preferCardPrompt) => update({ preferCardPrompt })}
      />
      <Toggle
        label={t('优先使用角色卡历史后指令')}
        value={preset.preferCardInstructions}
        change={(preferCardInstructions) => update({ preferCardInstructions })}
      />
      <Toggle
        label={t('优先保留对话示例')}
        value={preset.pinExamples}
        change={(pinExamples) => update({ pinExamples })}
      />
    </>
  )
}

export function QuickPrompts({ preset: { prompts }, update }: Editor) {
  const t = useT()
  return [
    ['main', t('主提示词')],
    ['nsfw', t('辅助提示词')],
    ['jailbreak', t('历史后指令')],
  ].map(([key, name]) => {
    const prompt = prompts.find((p) => p.identifier === key)
    return (
      prompt && (
        <label key={key} className="field">
          {name}
          <textarea
            rows={key === 'main' ? 4 : 2}
            maxLength={40000}
            value={prompt.content}
            onChange={(e) =>
              update({ prompts: prompts.map((p) => (p === prompt ? { ...p, content: e.target.value } : p)) })
            }
          />
        </label>
      )
    )
  })
}

export function StopSequences({ preset: { generation, completion }, update }: Editor) {
  const t = useT()
  const flags = [
    ['allowUserName', '允许模型代替用户发言'],
    ['allowActorName', '保留角色名称前缀'],
    ['disableGroupTrimming', '允许同一回复包含其他群成员的台词'],
    ['expandStops', '展开停止字符串中的宏'],
  ] as const
  return (
    <>
      {flags.map(([key, label]) => (
        <Toggle
          key={key}
          label={t(label)}
          value={completion?.[key] ?? true}
          change={(value) => update({ completion: { ...completion, [key]: value } })}
        />
      ))}
      <small>{t('仅按行首的名称和英文冒号识别发言。停止字符串在本地也生效，模型仍可能继续计费。')}</small>
      <small>{t('最多 64 个非空停止字符串，留空删除。预览可查看实际发送数量。')}</small>
      {Array.from({ length: Math.min(maxStopSequences, Math.max(4, (generation?.stop?.length ?? 0) + 1)) }, (_, i) => (
        <textarea
          key={i}
          aria-label={`${t('停止序列')} ${i + 1}`}
          rows={1}
          maxLength={maxStopLength}
          value={generation?.stop?.[i] ?? ''}
          onChange={(e) => {
            const stop = [...(generation?.stop ?? [])]
            stop[i] = e.target.value
            update({ generation: { ...generation, stop } })
          }}
        />
      ))}
    </>
  )
}

export function FormatGrid(props: Editor & { supportsStop?: boolean; tools: ReactNode; selectPreset: ReactNode }) {
  const t = useT()
  return (
    <>
      <div className="format-notice">
        <Icon icon={faTriangleExclamation} size={14} />{' '}
        {t('格式与生成设置共用预设。保存后，引用此预设的会话都会生效。')}
      </div>
      <div className="format-grid">
        <section className="stack">
          <div className="spread standout preset-heading">
            <h4>{t('上下文模板')}</h4>
            {props.tools}
          </div>
          {props.selectPreset}
          <Templates {...props} fields={context} />
        </section>
        <section className="stack">
          <h4 className="standout">{t('上下文格式')}</h4>
          <MessageFields {...props} />
          <CharacterFields {...props} />
          <h4 className="standout">{t('指令模板')}</h4>
          <Templates {...props} fields={instructions} />
        </section>
        <section className="stack">
          <h4 className="standout">{t('系统提示词')}</h4>
          <QuickPrompts {...props} />
          <h4 className="standout">{t('自定义停止字符串')}</h4>
          {props.supportsStop === false && <small>{t('此模型不接收停止字符串，仅在本地处理。')}</small>}
          <StopSequences {...props} />
        </section>
      </div>
    </>
  )
}
