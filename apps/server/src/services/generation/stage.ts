import {
  foldStage,
  getRuleSystem,
  matchByName,
  mergeStateSchemas,
  parseInitVars,
  parseStageMessage,
  parseStateSchema,
  resolveCombatStart,
  schemaInitVars,
} from '@nobot/core/stage'
import {
  cardVnSchema,
  EXPRESSIONS,
  type MessageMeta,
  type MessageRole,
  type MessageStatus,
  type PlayPresetData,
  type StateSchema,
} from '@nobot/shared'
import { eq } from 'drizzle-orm'
import { db } from '../../db/client'
import { messages } from '../../db/schema'
import { backgroundsForChat } from '../backgrounds/backgrounds'
import { computeVars, getChatRow, loadPath } from '../chat-reader'
import { getDefault, listPlayPresets } from '../playPresets'
import { readTemporaryActors } from '../sprites/temporary-actors'
import { readSheet } from '../trpg/trpg-sheet'
import { createActorResolver, findMember, stageMembers } from './cast'
import { reconcileCg } from './cg'
import { loadLore, resolvePersona } from './sources'

export { matchStageMember, stageMembers } from './cast'

const cardConfig = (extensions: Record<string, unknown>) => cardVnSchema.safeParse(extensions.nobot_vn).data

export function resolvePlayPreset(chatId: string) {
  const chat = getChatRow(chatId)
  const presets = listPlayPresets()
  const explicit = presets.find((preset) => preset.id === chat.playPresetId)
  if (explicit) return { id: explicit.id, data: explicit.data }
  const name = stageMembers(chatId)
    .map((member) => cardConfig(member.extensions)?.preset)
    .find((value) => !!value)
  const preset = presets.find((preset) => preset.name === name) ?? getDefault()
  return { id: preset.id, data: preset.data }
}

export function resolveStateSchema(
  chatId: string,
  preset: PlayPresetData,
  members = stageMembers(chatId),
): StateSchema {
  const base = parseStateSchema(preset.state.schema).schema
  let card: StateSchema = {}
  let hasCard = false
  for (const member of members) {
    const text = cardConfig(member.extensions)?.schema
    if (!text?.trim()) continue
    hasCard = true
    card = mergeStateSchemas(card, parseStateSchema(text).schema)
  }
  return preset.state.schemaSource === 'preset'
    ? base
    : preset.state.schemaSource === 'card'
      ? hasCard
        ? card
        : base
      : mergeStateSchemas(card, base)
}

export function initialVars(chatId: string) {
  const { data } = resolvePlayPreset(chatId)
  if (!data.directives.enabled) return { vars: {}, rules: {} }
  const members = stageMembers(chatId)
  return buildInitialVars(chatId, data, members, resolveStateSchema(chatId, data, members))
}

export function buildInitialVars(
  chatId: string,
  data: PlayPresetData,
  members: ReturnType<typeof stageMembers>,
  schema: StateSchema,
) {
  if (!data.directives.enabled) return { vars: {}, rules: {} }
  const vars = schemaInitVars(schema)
  const rules = getRuleSystem(data.trpg.ruleSystem)
  const persona = resolvePersona(getChatRow(chatId))
  // 优先级：schema 默认值 < sheet < InitVar < 路径上的 varsPatch / 手动值。
  if (rules) {
    if (persona.sheet) Object.assign(vars, rules.initVars('player', persona.sheet))
    for (const member of members) {
      const sheet = readSheet(member.extensions)
      if (sheet) Object.assign(vars, rules.initVars(member.name, sheet))
    }
  }
  if (!data.state.initVar) return { vars, rules: {} }
  const init = parseInitVars(
    loadLore(
      chatId,
      members.map((member) => member.id),
      persona.lorebookId,
    ),
  )
  return { vars: { ...vars, ...init.vars }, rules: init.rules }
}

/** 解析台词只需要演员名，避免为提示词和正文解析读取背景库与临时立绘。 */
export function knownStageNames(members: readonly { name: string }[], path: readonly { meta: MessageMeta }[]) {
  const names = new Set(members.map((member) => member.name))
  if (path.length) {
    const stage = foldStage(path.map((message) => message.meta.stage?.ops ?? []))
    for (const actor of stage.cast) names.add(actor.name)
  }
  return [...names]
}

export function computeStage(chatId: string, path: { meta: MessageMeta }[]) {
  if (!resolvePlayPreset(chatId).data.directives.enabled) return null
  const stage = foldStage(path.map((message) => message.meta.stage?.ops ?? []))
  const match = matchByName(stage.scene.bg ?? '', backgroundsForChat(chatId))
  stage.scene.backgroundId = match?.id ?? null
  const temporary = readTemporaryActors(chatId)
  const members = stage.cast.length ? stageMembers(chatId) : []
  for (const actor of stage.cast) {
    actor.characterId = findMember(members, actor.key)?.id ?? null
    const record = temporary[actor.key]
    // 生成中或失败时沿用旧图；被用户删掉的显示剪影
    actor.spriteUrl = record && record.status !== 'removed' ? record.image?.url : undefined
  }
  return stage
}

/** 正文解析是 assistant 变量补丁的唯一来源；续写和编辑都按全文重算。 */
export function applyStageParse(
  chatId: string,
  message: { role: MessageRole; status: MessageStatus; parentId: string | null; meta: MessageMeta },
  content: string,
  random: () => number = Math.random,
): MessageMeta {
  const meta = { ...message.meta }
  if (message.role !== 'assistant') return meta
  delete meta.stage
  delete meta.varsPatch
  delete meta.cg
  const { data } = resolvePlayPreset(chatId)
  if (!data.directives.enabled || message.status === 'error' || !content.trim()) return meta
  const path = loadPath(message.parentId)
  const members = stageMembers(chatId)
  const schema = resolveStateSchema(chatId, data, members)
  const before = computeVars(path, buildInitialVars(chatId, data, members, schema).vars)
  const actorFor = createActorResolver(chatId, members)
  const result = parseStageMessage(content, {
    knownNames: knownStageNames(members, path),
    narratorNames: [data.trpg.gmName],
    vars: before,
    inline: data.state.inline,
    mvu: data.state.mvu,
    expressions: [...EXPRESSIONS, ...data.sprites.customExpressions],
    narrationSplit: data.dialog.narrationSplit,
  })
  const rules = getRuleSystem(data.trpg.ruleSystem)
  const vars = { ...before, ...result.varsPatch }
  const previousStarts = message.meta.stage?.ops.filter((op) => op.op === 'combat' && op.action === 'start') ?? []
  let startIndex = 0
  const resolve = (op: (typeof result.stage.ops)[number]) => {
    // 续写会重解析全文，已有且参与者相同的开战操作复用先攻，避免无意重掷。
    const previous = op.op === 'combat' && op.action === 'start' ? previousStarts[startIndex++] : undefined
    if (
      op.op === 'combat' &&
      op.action === 'start' &&
      previous?.op === 'combat' &&
      previous.action === 'start' &&
      previous.order &&
      JSON.stringify(previous.who) === JSON.stringify(op.who)
    )
      return { ...op, order: previous.order }
    const resolved = resolveCombatStart(op, (who) => {
      const actor = actorFor(who)
      return rules?.initiative({ name: actor.prefix, sheet: actor.sheet, vars }, random) ?? 0
    })
    if (resolved.op === 'combat' && resolved.action === 'start' && resolved.order) {
      resolved.order = resolved.order.map((entry) => ({
        ...entry,
        characterId: actorFor(entry.name).characterId,
      }))
    }
    return resolved
  }
  // beats 与 ops 引用同一次掷骰，前端逐拍播放和后端回放必须看到相同先攻。
  const resolved = new Map(result.stage.ops.map((op) => [op, resolve(op)]))
  result.stage.ops = result.stage.ops.map((op) => resolved.get(op)!)
  for (const beat of result.stage.beats) {
    if (beat.kind === 'stage') beat.ops = beat.ops.map((op) => resolved.get(op) ?? resolve(op))
  }
  meta.stage = result.stage
  if (message.meta.cg?.length) {
    const cg = reconcileCg(result.stage.beats, message.meta.cg)
    if (cg.length) meta.cg = cg
  }
  if (result.varsPatch !== null) meta.varsPatch = result.varsPatch
  return meta
}

/**
 * 补解析：激活路径上还没有 meta.stage 的角色回复（开场白、开启指令之前的旧消息）按从旧到新的顺序解析一遍并存下来。
 * 必须按顺序，因为每条的变量计算依赖前面的结果。没开指令时什么都不做；解析过的消息不会重复解析。
 */
export function backfillStage(chatId: string) {
  if (!resolvePlayPreset(chatId).data.directives.enabled) return
  const leaf = getChatRow(chatId).activeLeafId
  for (const message of loadPath(leaf)) {
    if (message.role !== 'assistant' || message.status !== 'done') continue
    const { stage, cg } = message.meta
    let meta: MessageMeta
    if (!stage && message.content.trim()) {
      meta = applyStageParse(chatId, message, message.content)
    } else {
      // 旧版本编辑正文后可能留下已失效的拍序号，按现有正文中的指令修复。
      if (
        !cg?.length ||
        cg.every((entry) => {
          const beat = stage?.beats[entry.beat]
          return beat?.kind === 'cg' && beat.prompt === entry.prompt
        })
      )
        continue
      const matched = reconcileCg(stage?.beats ?? [], cg)
      meta = { ...message.meta, cg: matched.length ? matched : undefined }
    }
    db.update(messages).set({ meta }).where(eq(messages.id, message.id)).run()
  }
}
