import { buildPrompt, PromptBudgetError, selectSpeakers } from '@nobot/core'
import type { GenerateInput, GenerationType, MessageDTO, MessageMeta } from '@nobot/shared'
import { eq } from 'drizzle-orm'
import { db } from '../../db/client'
import { messages } from '../../db/schema'
import { HttpError, notFound, promptBudgetMessage } from '../../errors'
import { runTransform } from '../../extensions/registry'
import { t } from '../../i18n'
import { enabledToolNames } from '../../tools'
import { getAttachment } from '../attachments'
import { replaceImageAttachments } from '../caption'
import { loadMessage, loadPath } from '../chat-reader'
import { multiplayerPrompt } from '../rooms/prompt'
import { assemble, type GenerationContext } from './context'

export interface GenerationPlan {
  instruction?: string | undefined
  type: GenerationType
  /** 第一位发言者的回复挂在这条消息下面 */
  parentId: string | null
  speakers: string[]
  /** 续写时被续写的消息 */
  continueTarget: MessageDTO | null
  userMessage?: MessageDTO
  pendingUser?: { text: string; meta: MessageMeta }
}

/** 群聊里自上一条用户消息以来已经说过话的角色（pooled 发言顺序用） */
function spokenSinceUser(path: MessageDTO[]): string[] {
  const spoken: string[] = []
  for (let i = path.length - 1; i >= 0; i--) {
    const m = path[i] as MessageDTO
    if (m.role === 'user') break
    if (m.role === 'assistant' && m.speakerId) spoken.push(m.speakerId)
  }
  return spoken
}

export function pickSpeakers(
  ctx: GenerationContext,
  leafId: string | null,
  userTriggered: boolean,
  forced?: string,
): string[] {
  if (!ctx.group) return [ctx.members[0]?.id as string]
  const path = loadPath(leafId)
  const last = path.at(-1)
  if (leafId && !last) throw notFound(t('消息'))
  return selectSpeakers({
    members: ctx.group.members.map((m) => ({
      id: m.characterId,
      name: m.name,
      muted: m.muted,
      talkativeness: m.talkativeness,
    })),
    activation: ctx.group.activation,
    allowSelfResponses: ctx.group.allowSelfResponses,
    lastMessage: last ? { role: last.role, speakerId: last.speakerId, content: last.content } : null,
    spokenSinceUser: spokenSinceUser(path),
    userTriggered,
    ...(forced ? { forcedSpeakerId: forced } : {}),
    random: Math.random,
  })
}

/** 校验发言目标和首轮提示词预算，在登记任务及写入用户消息前完成。 */
export function prepareGeneration(ctx: GenerationContext, input: GenerateInput): GenerationPlan {
  const chatId = ctx.chat.id
  const leafId = ctx.chat.activeLeafId
  const enabledTools = enabledToolNames(chatId, ctx.preset.samplers)
  const firstMember = ctx.members[0]?.id as string

  let plan: GenerationPlan
  const attachments = input.mode === 'send' ? input.images.map(getAttachment) : []
  let pendingUserText: string | null = null
  switch (input.mode) {
    case 'send': {
      pendingUserText =
        input.text.trim() || attachments.length ? input.text : ctx.preset.utility.sendIfEmpty || input.text
      plan = { type: 'normal', parentId: leafId, speakers: ctx.group ? [] : [firstMember], continueTarget: null }
      break
    }
    case 'regenerate': {
      const target = db.select().from(messages).where(eq(messages.id, input.targetId)).get()
      if (!target || target.chatId !== chatId) throw notFound(t('消息'))
      if (target.role !== 'assistant' || !target.parentId) {
        throw new HttpError(400, 'BAD_REQUEST', t('只能重新生成角色的回复'))
      }
      plan = {
        type: 'regenerate',
        parentId: target.parentId,
        speakers: [target.speakerId ?? firstMember],
        continueTarget: null,
      }
      break
    }
    case 'continue': {
      const target = loadMessage(input.targetId)
      if (target.chatId !== chatId) throw notFound(t('消息'))
      if (target.role !== 'assistant' || target.id !== leafId) {
        throw new HttpError(400, 'BAD_REQUEST', t('只能续写当前最后一条角色回复'))
      }
      plan = {
        type: 'continue',
        parentId: target.parentId,
        speakers: [target.speakerId ?? firstMember],
        continueTarget: target,
      }
      break
    }
    case 'trigger': {
      plan = {
        type: 'normal',
        parentId: leafId,
        speakers: pickSpeakers(ctx, leafId, false, input.speakerId),
        continueTarget: null,
      }
      if (plan.speakers.length === 0)
        throw new HttpError(400, 'NO_SPEAKER', t('没有可以发言的角色（成员都被静音了？）'))
      break
    }
  }

  plan.instruction = input.mode === 'trigger' ? input.instruction : undefined
  const multiplayer = multiplayerPrompt(chatId, leafId)
  if (multiplayer) plan.speakers = plan.speakers.slice(0, 3)

  // 先组装一遍第一位发言者的 Prompt：超长、缺连接等问题在这里就报错，不写入任何东西
  const preflight = assemble(ctx, {
    instruction: plan.instruction,
    type: plan.type,
    speakerId: plan.speakers[0] ?? firstMember,
    leafId: plan.continueTarget ? plan.continueTarget.id : plan.parentId,
    enabledTools,
    ...(pendingUserText !== null
      ? {
          pending: {
            role: 'user' as const,
            content: pendingUserText,
            ...(input.mode === 'send' && input.check ? { check: input.check } : {}),
          },
        }
      : {}),
  })

  if (attachments.length) {
    const pending = preflight.input.history.find((message) => message.id === 'pending')
    if (pending) {
      pending.images = attachments.map((image) => image.id)
      preflight.input.history = replaceImageAttachments(preflight.input.history, ctx.connection)
    }
    try {
      buildPrompt(preflight.input)
    } catch (error) {
      if (error instanceof PromptBudgetError)
        throw new HttpError(400, 'PROMPT_TOO_LONG', promptBudgetMessage(error.message))
      throw error
    }
  }

  if (pendingUserText !== null) {
    plan.pendingUser = {
      text: runTransform('transformInput', pendingUserText, chatId),
      meta: {
        name: ctx.persona.name,
        ...(attachments.length ? { images: attachments } : {}),
        ...(input.mode === 'send' && input.check ? { check: input.check } : {}),
      },
    }
  }

  return plan
}
