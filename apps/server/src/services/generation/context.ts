import {
  type BuildInput,
  buildPrompt,
  type HistoryMessage,
  PromptBudgetError,
  type PromptCharacter,
  type ScanEntry,
} from '@nobot/core'
import {
  describeCheck,
  normalizeDeliveryTags,
  renderDirectiveInstructions,
  renderDirectiveReminder,
  stateStageName,
  toDisplayText,
} from '@nobot/core/stage'
import {
  type ChatMessage,
  type CheckResult,
  chatVoiceConfigSchema,
  EXPRESSIONS,
  type GenerationType,
  type GroupDTO,
  type MessageRole,
  type PresetData,
  type PromptPreview,
} from '@nobot/shared'
import { eq, inArray } from 'drizzle-orm'
import { db, getSetting } from '../../db/client'
import { type ApiPresetRow, type CharacterRow, type ChatRow, characters } from '../../db/schema'
import { HttpError, notFound, promptBudgetMessage } from '../../errors'
import { audioSettings as audioSettingsSchema } from '../../extensions/builtin/audio/tts/settings'
import { collectMacros, runAfterPrompt, runBeforePrompt } from '../../extensions/registry'
import { t } from '../../i18n'
import { enabledToolNames } from '../../tools'
import { listAudioTracks } from '../audio/audio-library'
import { backgroundsForChat } from '../backgrounds/backgrounds'
import { replaceImageAttachments } from '../caption'
import { computeVars, getChatRow, loadGroupDTO, loadPath } from '../chat-reader'
import { matchLoreVectors } from '../lore-vectors'
import { resolveProfile } from '../profiles'
import { multiplayerPrompt } from '../rooms/prompt'
import { getWorldInfoSettings, SETTING_KEYS } from '../settings'
import { listSprites } from '../sprites/sprites'
import { chatRules, describeParty } from '../trpg/trpg'
import { readSheet } from '../trpg/trpg-sheet'
import { stageMembers } from './cast'
import { loadLore, resolvePersona } from './sources'
import { buildInitialVars, knownStageNames, resolvePlayPreset, resolveStateSchema } from './stage'

export { loadLore, resolvePersona } from './sources'

/**
 * 生成上下文：准备模型连接、参与者和世界书，消息路径在每轮组装时读取。
 * 生成、代写、Prompt 预览都走这里，保证三者看到的东西完全一样。
 * 这一步之后的组装（buildPrompt）是纯函数。
 */
export interface GenerationContext {
  chat: ChatRow
  /** 连接配置（地址、Key、模型）。预览时连接缺失不报错，所以可能为 null */
  connection: ApiPresetRow | null
  preset: PresetData
  persona: { id: string | null; name: string; description: string; lorebookId: string | null }
  /** 会话里可能发言的角色：单人会话只有一个，群聊是全部成员（按成员顺序） */
  members: PromptCharacter[]
  group: GroupDTO | null
  loreEntries: ScanEntry[]
}

export function toPromptCharacter(row: CharacterRow, muted = false): PromptCharacter {
  return {
    id: row.id,
    name: row.name,
    muted,
    fields: {
      name: row.name,
      description: row.description,
      personality: row.personality,
      scenario: row.scenario,
      first_mes: row.firstMes,
      alternate_greetings: row.alternateGreetings,
      mes_example: row.mesExample,
      system_prompt: row.systemPrompt,
      post_history_instructions: row.postHistoryInstructions,
      creator_notes: row.creatorNotes,
      tags: row.tags,
      creator: row.creator,
      character_version: row.characterVersion,
    },
    extras: {
      sheet: readSheet(row.extensions),
      talkativeness: row.talkativeness,
      characterNote: row.characterNote,
      characterNoteDepth: row.characterNoteDepth,
      characterNoteRole: row.characterNoteRole,
      defaultPersonaId: row.defaultPersonaId,
      defaultBackgroundId: row.defaultBackgroundId,
    },
  }
}

export function loadGenerationContext(chatId: string, opts: { requireConnection: boolean }): GenerationContext {
  const chat = getChatRow(chatId)
  const persona = resolvePersona(chat)
  const group = chat.groupId ? loadGroupDTO(chat.groupId) : null

  let members: PromptCharacter[]
  if (group) {
    const rows = db
      .select()
      .from(characters)
      .where(
        inArray(
          characters.id,
          group.members.map((m) => m.characterId),
        ),
      )
      .all()
    const byId = new Map(rows.map((row) => [row.id, row]))
    members = group.members
      .map((m) => {
        const row = byId.get(m.characterId)
        return row ? toPromptCharacter(row, m.muted) : null
      })
      .filter((x): x is PromptCharacter => x !== null)
    if (members.length === 0) throw new HttpError(400, 'EMPTY_GROUP', t('这个群聊没有任何成员'))
  } else {
    const row = chat.characterId ? db.select().from(characters).where(eq(characters.id, chat.characterId)).get() : null
    if (!row) throw notFound(t('角色'))
    members = [toPromptCharacter(row)]
  }

  const resolved = resolveProfile(chat, opts.requireConnection)

  return {
    chat,
    connection: resolved.connection,
    preset: resolved.preset,
    persona,
    members,
    group,
    loreEntries: loadLore(
      chat.id,
      members.map((m) => m.id),
      persona.lorebookId,
    ),
  }
}

/** 把激活路径上的消息转成组装用的历史（失败的消息不发给模型） */
export function toHistory(
  ctx: GenerationContext,
  leafId: string | null,
  plainHistory = false,
  includeContext = true,
): HistoryMessage[] {
  return formatHistory(ctx, loadHistory(ctx, leafId), plainHistory, includeContext)
}

/** 一次组装共享同一条路径和舞台快照，避免历史文本与指令分别读取整段对话。 */
function loadHistory(ctx: GenerationContext, leafId: string | null) {
  const path = loadPath(leafId)
  const preset = resolvePlayPreset(ctx.chat.id).data
  const knownNames = knownStageNames(ctx.members, preset.directives.enabled ? path : [])
  return { path, preset, knownNames }
}

function formatHistory(
  ctx: GenerationContext,
  { path, preset, knownNames }: ReturnType<typeof loadHistory>,
  plainHistory = false,
  includeContext = true,
): HistoryMessage[] {
  const names = new Map(ctx.members.map((m) => [m.id, m.name]))
  const assistants = path.filter((m) => m.role === 'assistant' && m.status !== 'error')
  const keep = new Set(
    preset.directives.keepInHistory
      ? (preset.directives.keepRecent > 0 ? assistants.slice(-preset.directives.keepRecent) : assistants).map(
          (m) => m.id,
        )
      : [],
  )
  const seeGeneratedImages =
    getSetting<Record<string, unknown>>(SETTING_KEYS.extensionSettings('image-gen'))?.seeGeneratedImages === true
  // 关闭的生图结果不占用普通工具的图片名额，重试中的旧成品也不会提前发送。
  const toolImages = path.filter(
    (m) =>
      m.role === 'tool' &&
      m.meta.images?.length &&
      m.status !== 'error' &&
      !m.meta.excluded &&
      (!m.meta.imageGen || (seeGeneratedImages && m.meta.imageGen.status === 'done')),
  )
  const limit = ctx.preset.samplers.toolImageLimit
  const recent = new Set(limit > 0 ? toolImages.slice(-limit).map((m) => m.id) : [])
  return path
    .filter(
      (m) =>
        m.status !== 'error' &&
        m.meta.excluded !== true &&
        !(m.role !== 'user' && m.role !== 'tool' && m.meta.imageGen?.hidden === true) &&
        // tool 消息必须保留：它和上一条的 tool_calls 成对出现，丢掉会让模型以为工具没执行而反复调用
        !(
          m.role !== 'user' &&
          m.role !== 'tool' &&
          !m.meta.images?.length &&
          (m.meta.imageGen?.status === 'pending' || m.meta.imageGen?.status === 'error')
        ),
    )
    .map((m) => ({
      id: m.id,
      role: m.role,
      content:
        (!m.content && m.meta.imageGen?.caption
          ? m.meta.imageGen.caption
          : !m.content && m.role !== 'user' && m.role !== 'tool' && (m.meta.imageGen || m.meta.images?.length)
            ? `(Sent an image${m.meta.imageGen?.prompt ? `: ${m.meta.imageGen.prompt}` : ''})`
            : (plainHistory || (preset.directives.enabled && !keep.has(m.id))) && m.role === 'assistant'
              ? toDisplayText(m.content, { knownNames, narratorNames: [preset.trpg.gmName], speaker: 'plain' })
              : m.role === 'assistant'
                ? normalizeDeliveryTags(m.content)
                : m.content) +
        (m.role === 'tool' && m.meta.images?.length && !recent.has(m.id)
          ? `\n[Tool returned ${m.meta.images.length} image(s); images omitted from history.]`
          : '') +
        (m.role === 'user' && includeContext && m.meta.context ? `\n${m.meta.context}` : '') +
        (m.role === 'user' && m.meta.check ? `\n${describeCheck(m.meta.check)}` : '') +
        (m.meta.choice?.counts
          ? `\n[Room vote counts by option: ${m.meta.choice.counts.map((count, index) => `${index + 1}=${count}`).join(', ')}.]`
          : ''),
      name:
        m.role === 'user'
          ? m.meta.author
            ? (m.meta.name ?? m.meta.author.name)
            : ctx.persona.name
          : m.role === 'tool'
            ? (m.meta.toolName ?? 'tool')
            : ((m.speakerId && names.get(m.speakerId)) ?? m.meta.name ?? ctx.members[0]?.name ?? ''),
      speakerId: m.speakerId,
      ...((m.role === 'user' || (m.role === 'tool' && recent.has(m.id))) && m.meta.images?.length
        ? { images: m.meta.images.map((image) => image.id) }
        : {}),
      ...(m.meta.toolCalls ? { toolCalls: m.meta.toolCalls } : {}),
      ...(m.meta.toolCallId ? { toolCallId: m.meta.toolCallId } : {}),
    }))
}

export interface AssembleOptions {
  /** 只随当前生成传递，不写入历史。 */
  instruction?: string | undefined
  type: GenerationType
  speakerId: string
  /** 历史的最后一条（新回复挂在它下面；续写时就是被续写的消息） */
  leafId: string | null
  /** 还没入库的用户消息（预览时用） */
  pending?: { role: MessageRole; content: string; check?: CheckResult }
  /** 静默任务不遵循聊天正文的舞台输出格式。 */
  vectorMatches?: readonly string[]
  quiet?: boolean
  /** 静默指令在后处理完成后追加，组装历史时也要预留空间。 */
  reservedTokens?: number
  /** 图片等纯文本辅助任务不需要保留历史舞台协议。 */
  plainHistory?: boolean
  /** 兼容无工具的静默生成；实际启用名单在此按会话统一解析。 */
  toolsEnabled?: boolean
  enabledTools?: string[]
}

/** 组装一次 Prompt：扩展前置钩子 → buildPrompt → 扩展后置钩子 */
export function assemble(ctx: GenerationContext, opts: AssembleOptions): PromptPreview & { input: BuildInput } {
  const speaker = ctx.members.find((m) => m.id === opts.speakerId) ?? ctx.members[0]
  if (!speaker) throw new HttpError(400, 'NO_SPEAKER', t('找不到发言的角色'))
  const multiplayer = multiplayerPrompt(ctx.chat.id, opts.leafId)
  const snapshot = loadHistory(ctx, opts.leafId)
  const history = replaceImageAttachments(formatHistory(ctx, snapshot, opts.plainHistory), ctx.connection)
  // pending 仅用于尚未入库的预览正文，不接收 meta；扩展追加的消息统一走上面的历史路径。
  if (opts.pending) {
    history.push({
      id: 'pending',
      role: opts.pending.role,
      content: opts.pending.check
        ? `${opts.pending.content}\n${describeCheck(opts.pending.check)}`
        : opts.pending.content,
      name: ctx.persona.name,
      speakerId: null,
    })
  }

  let input: BuildInput = {
    type: opts.type,
    preset: ctx.preset,
    reservedTokens: opts.reservedTokens,
    // 房间里必须保留每个真人的名字；角色那一侧按预设原样处理，强加前缀只会被模型模仿进回复
    forceUserNames: !!multiplayer,
    speaker,
    group: ctx.group
      ? {
          name: ctx.group.name,
          members: ctx.members,
          mode: ctx.group.generationMode,
          scenarioOverride: ctx.group.scenarioOverride,
        }
      : null,
    persona: {
      name: multiplayer?.user ?? ctx.persona.name,
      description: multiplayer?.description ?? ctx.persona.description,
    },
    history,
    lore: {
      entries: ctx.loreEntries,
      settings: getWorldInfoSettings(),
      vectorMatches: opts.vectorMatches,
      activationHistory: loadPath(opts.leafId)
        .filter((message) => message.status !== 'error')
        .map((message) => ({ activated: message.meta.lore?.activated }))
        .concat(opts.pending ? [{ activated: undefined }] : []),
    },
    chat: {
      id: ctx.chat.id,
      leafId: opts.leafId,
      authorNote: ctx.chat.authorNote,
      authorNoteDepth: ctx.chat.authorNoteDepth,
      authorNoteRole: ctx.chat.authorNoteRole,
    },
    enabledTools:
      opts.enabledTools ??
      (opts.toolsEnabled === false || opts.type === 'impersonate'
        ? []
        : enabledToolNames(ctx.chat.id, ctx.preset.samplers, opts.speakerId)),
    now: new Date(),
    macros: { ...collectMacros(ctx.chat.id), ...(multiplayer ? { players: () => multiplayer.players } : {}) },
  }
  const { preset: play, path } = snapshot
  const members = stageMembers(ctx.chat.id)
  const schema = resolveStateSchema(ctx.chat.id, play, members)
  const init = buildInitialVars(ctx.chat.id, play, members, schema)
  const vars = computeVars(path, init.vars)
  input.stages = Object.fromEntries(
    Object.entries(schema).map(([key, field]) => [key, stateStageName(field.stages, vars[key])]),
  )
  if (play.directives.enabled && play.interaction.stageLore) {
    input.lore.scanText = Object.entries(input.stages)
      .filter(([, name]) => name)
      .map(([key, name]) => `${key}_stage: ${name}`)
      .join('\n')
  }
  if (play.directives.enabled && opts.type !== 'impersonate' && !opts.quiet) {
    const audioEnabled = getSetting<Record<string, boolean>>(SETTING_KEYS.extensionsEnabled)?.audio === true
    const audioSettings = getSetting<Record<string, unknown>>(SETTING_KEYS.extensionSettings('audio'))
    const tracks = audioEnabled && audioSettings?.listInPrompt !== false ? listAudioTracks() : []
    const globalAudio = audioSettingsSchema.parse(audioSettings ?? {})
    const chatAudio = chatVoiceConfigSchema.safeParse(getSetting(`extdata:audio:tts-chat:${ctx.chat.id}`)).data
    const richDelivery =
      audioEnabled &&
      (chatAudio?.enabled ?? globalAudio.ttsEnabled) &&
      (chatAudio?.deliveryMode ?? globalAudio.deliveryMode) === 'rich'
    const instructionInput = {
      richDelivery,
      ...play.directives,
      kinds: play.directives.kinds.filter((kind) => kind !== 'audio' || audioEnabled),
      bgm: tracks.filter((track) => track.kind === 'bgm').map((track) => track.name),
      sfx: tracks.filter((track) => track.kind === 'sfx').map((track) => track.name),
      cast: snapshot.knownNames,
      expressions: [...EXPRESSIONS, ...play.sprites.customExpressions],
      outfits: Object.fromEntries(
        ctx.members.map((member) => [
          member.name,
          [
            ...new Set(
              listSprites(member.id)
                .map((sprite) => sprite.outfit)
                .filter(Boolean),
            ),
          ],
        ]),
      ),
      backgrounds: backgroundsForChat(ctx.chat.id).map((row) => row.name),
      schema,
      rules: init.rules,
      vars,
      valuesInPrompt: play.state.valuesInPrompt,
    }
    input.injections = []
    if (play.directives.inject)
      input.injections.push({
        id: 'stage',
        label: t('舞台指令'),
        labelCode: 'stage',
        role: 'system',
        content: [
          renderDirectiveInstructions(instructionInput),
          ...(play.directives.kinds.includes('combat') || chatRules(ctx.chat.id)
            ? [
                'For random outcomes call roll_dice; for ability, skill, or saving throw checks call ability_check. Never invent dice results. Prefix choice checks with [Perception DC 12] using English skill names (legacy Chinese skill names are also accepted).',
                describeParty(ctx.chat.id, vars),
              ]
            : []),
        ]
          .filter(Boolean)
          .join('\n\n'),
        position: play.directives.position,
        depth: play.directives.position === 'author_note' ? ctx.chat.authorNoteDepth : play.directives.depth,
      })
    if (play.directives.reminder)
      input.injections.push({
        id: 'stage_reminder',
        label: t('舞台指令提醒'),
        labelCode: 'stage_reminder',
        position: 'end',
        role: play.directives.reminderRole,
        content: renderDirectiveReminder({ ...instructionInput, reminderTemplate: play.directives.reminderTemplate }),
      })
  }
  // 多人约束属于固定上下文，不能随最早的历史消息一起被预算淘汰。
  if (multiplayer) {
    input.injections ??= []
    input.injections.push({
      id: 'multiplayer',
      label: t('多人场景'),
      labelCode: 'multiplayer',
      position: 'after_char',
      role: 'system',
      content: multiplayer.note,
    })
  }
  if (opts.instruction && !opts.quiet) {
    input.injections ??= []
    input.injections.push({
      id: 'trigger-instruction',
      label: 'Trigger instruction',
      content: opts.instruction,
      position: 'depth',
      depth: 0,
      role: 'system',
    })
  }
  input = runBeforePrompt(input)

  try {
    const { messages, report } = buildPrompt(input)
    report.excludedCount = loadPath(opts.leafId).filter((m) => m.meta.excluded === true).length
    const finalMessages: ChatMessage[] = runAfterPrompt(messages, ctx.chat.id)
    return { messages: finalMessages, report, input }
  } catch (e) {
    if (e instanceof PromptBudgetError) throw new HttpError(400, 'PROMPT_TOO_LONG', promptBudgetMessage(e.message))
    throw e
  }
}

/** 网络与缓存留在服务层，向量命中后仍走同一套纯扫描和预算。 */
export async function assembleWithVectors(ctx: GenerationContext, opts: AssembleOptions, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const settings = getWorldInfoSettings()
  // 向量检索只读取正文，避免外部素材触发世界书；总结素材也始终直接读取数据库正文。
  const history = toHistory(ctx, opts.leafId, opts.plainHistory, false).filter(
    (message) => message.role === 'user' || message.role === 'assistant',
  )
  if (opts.pending)
    history.push({
      id: 'pending',
      role: opts.pending.role,
      content: opts.pending.check
        ? `${opts.pending.content}\n${describeCheck(opts.pending.check)}`
        : opts.pending.content,
      name: ctx.persona.name,
      speakerId: null,
    })
  const vectorMatches = await matchLoreVectors(ctx.loreEntries, history, settings, fetch, signal)
  signal?.throwIfAborted()
  return assemble(ctx, { ...opts, vectorMatches })
}
