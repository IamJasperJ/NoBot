import type { PromptCharacter } from '@nobot/core'
import type {
  GenerateEvent,
  GenerateInput,
  GenerationType,
  ImpersonateEvent,
  MessageDTO,
  MessageMeta,
  ToolCall,
} from '@nobot/shared'
import { eq } from 'drizzle-orm'
import { db, newId } from '../../db/client'
import { chats, messages } from '../../db/schema'
import { HttpError } from '../../errors'
import { prepareUserTranslation } from '../../extensions/builtin/translate'
import { emitServerEvent, notifyChatChanged, runTransform } from '../../extensions/registry'
import { t } from '../../i18n'
import { buildRequestBody, chatCompletion, toLlmConnection } from '../../llm/openai'
import { enabledToolNames, runTool, toOpenAITools } from '../../tools'
import { redactImages, resolveImages } from '../attachments'
import { applyAutomaticBackground, loreBackgroundId } from '../backgrounds/auto-background'
import { computeVars, loadMessage, loadPath } from '../chat-reader'
import { insertLog, logError } from '../logs'
import { multiplayerPrompt } from '../rooms/prompt'
import { classifyMessage } from './classify'
import { assembleWithVectors, type GenerationContext, loadGenerationContext } from './context'
import { type GenerationHooks, isGenerating, type Job, registerJob, releaseJob } from './jobs'
import { type GenerationPlan, pickSpeakers, prepareGeneration } from './plan'
import { applyStageParse, backfillStage, initialVars } from './stage'

/**
 * 生成任务。一次任务可能产出多条消息：
 * - 群聊：按发言顺序，每个角色说一条
 * - 工具调用：模型请求调用工具 → 执行 → 插入 tool 消息 → 同一个角色接着写（最多 samplers.maxToolRounds 轮）；
 *   有工具返回 endTurn 时，这一轮执行完就结束这个角色的回复
 *
 * 任务跑在后端，和浏览器连接解耦：浏览器刷新或断网，任务继续跑，重新连上后能接着看。
 * 内容先进内存，每秒写一次数据库，而不是每个 token 写一次。
 */

const FLUSH_INTERVAL_MS = 1000

export { abortGeneration, abortGenerationForChatDeletion, getJob, isGenerating } from './jobs'

/**
 * 订阅任务事件。会先「回放」当前这条消息到目前为止的状态（开始事件 + 已生成的内容），
 * 所以无论什么时候订阅都不会漏内容。之前已经完成的消息不回放（重新连接的前端会重新拉取会话）。
 */
export function subscribe(job: Job, listener: (e: GenerateEvent) => void): () => void {
  const original = listener
  listener = (event) => {
    try {
      Promise.resolve(original(event)).catch((error) => logError('generation subscriber', error))
    } catch (error) {
      logError('generation subscriber', error)
    }
  }
  if (job.current) {
    const { startEvent, base, content, reasoning } = job.current
    listener(startEvent)
    const text = content.slice(base.length)
    if (text || reasoning) listener({ type: 'delta', text, ...(reasoning ? { reasoning } : {}) })
  }
  if (job.finished) {
    for (const e of job.finished) listener(e)
    return () => {}
  }
  job.listeners.add(listener)
  return () => job.listeners.delete(listener)
}

function emit(job: Job, e: GenerateEvent) {
  for (const l of job.listeners) {
    try {
      l(e)
    } catch (error) {
      logError('generation emit', error)
    }
  }
}

const setLeaf = (chatId: string, leafId: string) =>
  db.update(chats).set({ activeLeafId: leafId, updatedAt: Date.now() }).where(eq(chats.id, chatId)).run()

// ---------------------------------------------------------------------------
// 发起
// ---------------------------------------------------------------------------

/**
 * 发起生成。同步完成：校验、组装一遍 Prompt（失败就直接报错，什么都不写入）、登记任务；
 * 真正调用模型在后台异步进行。
 */
export function startGeneration(chatId: string, input: GenerateInput, hooks?: GenerationHooks): Job {
  if (isGenerating(chatId)) throw new HttpError(409, 'BUSY', t('这个会话正在生成中，请先等它结束或点停止'))
  backfillStage(chatId)
  const ctx = loadGenerationContext(chatId, { requireConnection: true })
  const plan = prepareGeneration(ctx, input)
  const job: Job = {
    hooks,
    chatId,
    controller: new AbortController(),
    deleted: false,
    current: null,
    finished: null,
    listeners: new Set(),
  }
  registerJob(job)
  // 渠道等后台发起的生成，网页收到通知后才会接上这条流
  notifyChatChanged(chatId)
  void runJob(job, ctx, plan).catch((error) => logError('generation job', error))
  return job
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

async function runJob(job: Job, ctx: GenerationContext, plan: GenerationPlan) {
  const finished: GenerateEvent[] = []
  const { signal } = job.controller
  let roomMessageCount = 0
  try {
    const room = multiplayerPrompt(job.chatId, plan.parentId)
    if (plan.pendingUser) {
      const translated = await prepareUserTranslation(plan.pendingUser, job.chatId, signal)
      if (job.deleted) return
      const input = signal.aborted ? plan.pendingUser : translated
      const userId = newId()
      db.insert(messages)
        .values({
          id: userId,
          chatId: job.chatId,
          parentId: plan.parentId,
          role: 'user',
          content: input.text,
          meta: input.meta,
          createdAt: Date.now(),
        })
        .run()
      setLeaf(job.chatId, userId)
      plan.parentId = userId
      plan.userMessage = loadMessage(userId)
      emitServerEvent({ type: 'message:saved', message: plan.userMessage })
      if (ctx.group && !signal.aborted) plan.speakers = pickSpeakers(ctx, userId, true)
    }

    // 手动群聊或回复开始前停止时，仍要把已保存的用户消息推给客户端。
    if (plan.userMessage && (signal.aborted || plan.speakers.length === 0)) {
      const e: GenerateEvent = { type: 'message', message: plan.userMessage }
      finished.push(e)
      emit(job, e)
      return
    }
    let parentId = plan.parentId
    speakers: for (const [index, speakerId] of plan.speakers.entries()) {
      let type: GenerationType = index === 0 ? plan.type : 'normal'
      let continueTarget = index === 0 ? plan.continueTarget : null
      let userMessage = index === 0 ? plan.userMessage : undefined

      for (let round = 0; ; round++) {
        if (signal.aborted || (room && roomMessageCount >= 3)) break speakers
        job.hooks?.beforeMessage?.()
        if (signal.aborted) break speakers
        roomMessageCount++
        const step = await generateOne(job, ctx, {
          speakerId,
          parentId,
          type,
          continueTarget,
          userMessage,
          instruction: plan.instruction,
        })
        if (job.deleted) return
        if (step.error) finished.push(step.error)
        parentId = step.message.id
        // 出错或被中止：整个任务停下（群聊后面的人也不再发言）
        if (step.message.status !== 'done') break speakers
        const canUseTools = ctx.preset.samplers.functionCalling && round < ctx.preset.samplers.maxToolRounds
        if (!canUseTools || step.toolCalls.length === 0) break

        // 执行工具，结果作为 tool 消息挂在消息树上，然后同一个角色接着写
        let endTurn = false
        for (const call of step.toolCalls) {
          const vars = computeVars(loadPath(parentId), initialVars(job.chatId).vars)
          let result = signal.aborted
            ? { content: 'Tool call aborted by user.' }
            : await runTool(
                call.name,
                call.arguments,
                { chatId: job.chatId, speakerId, vars, signal },
                ctx.preset.samplers.disabledTools,
              )
          if (job.deleted) return
          if (signal.aborted) result = { content: 'Tool call aborted by user.' }
          if (result.endTurn) endTurn = true
          const toolId = newId()
          const meta: MessageMeta = { ...result.meta, toolCallId: call.id, toolName: call.name }
          // 工具媒体继承发起回复的隐私边界，不能把私密内容投递到公开渠道。
          if (result.meta?.stickers || result.meta?.images || result.meta?.imageGen) {
            meta.author = step.message.meta.author
            meta.channel = step.message.meta.channel
            meta.visibility = step.message.meta.visibility
            meta.hidden = step.message.meta.hidden
          }
          if (result.varsPatch) meta.varsPatch = result.varsPatch
          db.insert(messages)
            .values({
              id: toolId,
              chatId: job.chatId,
              parentId,
              role: 'tool',
              status: signal.aborted ? 'aborted' : 'done',
              speakerId,
              content: result.content,
              meta,
              createdAt: Date.now(),
            })
            .run()
          setLeaf(job.chatId, toolId)
          parentId = toolId
          emitServerEvent({ type: 'message:saved', message: loadMessage(toolId) })
          emit(job, { type: 'message', message: loadMessage(toolId) })
          if (result.onSaved && !signal.aborted) {
            try {
              await result.onSaved(toolId)
            } catch (error) {
              logError(t('扩展工具保存回调'), error)
            }
            if (job.deleted) return
          }
        }
        if (signal.aborted) {
          // 为本轮所有调用保存中止结果，保留完整配对；后续生成仍可阅读这条工具链。
          db.update(messages).set({ status: 'aborted' }).where(eq(messages.id, step.message.id)).run()
          emit(job, { type: 'message', message: loadMessage(step.message.id) })
          emitServerEvent({ type: 'message:saved', message: loadMessage(step.message.id) })
          break speakers
        }
        // 工具本身就是回复的结尾：这一轮的调用都执行完后不再请求模型续写
        if (endTurn) break
        type = 'normal'
        continueTarget = null
        userMessage = undefined
      }
    }
  } catch (e) {
    if (!job.deleted) {
      console.error('生成任务出错：', e)
      const err: GenerateEvent = {
        type: 'error',
        code: 'INTERNAL',
        message: e instanceof Error ? e.message : String(e),
      }
      finished.push(err)
      emit(job, err)
    }
  } finally {
    try {
      if (job.deleted) notifyChatChanged(job.chatId)
      else emitServerEvent({ type: 'generation:complete', chatId: job.chatId })
    } catch (error) {
      logError('generation complete', error)
    }
    job.current = null
    job.finished = [...finished, { type: 'complete' }]
    emit(job, { type: 'complete' })
    job.listeners.clear()
    releaseJob(job)
  }
}

interface StepInput {
  instruction?: string | undefined
  speakerId: string
  parentId: string | null
  type: GenerationType
  continueTarget: MessageDTO | null
  userMessage?: MessageDTO | undefined
}

/** 生成一条角色回复（或续写一条），返回最终消息和模型请求的工具调用 */
async function generateOne(
  job: Job,
  ctx: GenerationContext,
  step: StepInput,
): Promise<{ message: MessageDTO; toolCalls: ToolCall[]; error?: GenerateEvent }> {
  const { signal } = job.controller
  const connection = ctx.connection
  if (!connection) throw new HttpError(400, 'NO_API_PRESET', t('还没有配置模型连接'))
  const speaker = (ctx.members.find((m) => m.id === step.speakerId) ?? ctx.members[0]) as PromptCharacter
  const started = Date.now()
  const enabledTools = enabledToolNames(job.chatId, ctx.preset.samplers, speaker.id)

  // 1. 准备消息：续写复用原消息，否则插入一条空的 streaming 消息
  let messageId: string
  let base = ''
  if (step.continueTarget) {
    messageId = step.continueTarget.id
    const original = step.continueTarget.content
    base = original ? original + ctx.preset.behavior.continuePostfix : ''
    db.update(messages).set({ status: 'streaming' }).where(eq(messages.id, messageId)).run()
  } else {
    messageId = newId()
    db.insert(messages)
      .values({
        id: messageId,
        chatId: job.chatId,
        parentId: step.parentId,
        role: 'assistant',
        content: '',
        status: 'streaming',
        speakerId: speaker.id,
        meta: { name: speaker.name, model: connection.model },
        createdAt: Date.now(),
      })
      .run()
    setLeaf(job.chatId, messageId)
  }

  const startEvent: GenerateEvent = {
    type: 'start',
    assistantMessage: { ...loadMessage(messageId), content: base },
    ...(step.userMessage ? { userMessage: step.userMessage } : {}),
  }
  const current = { startEvent, base, content: base, reasoning: '' }
  job.current = current
  emit(job, startEvent)

  // 2. 组装 Prompt 并发请求
  const meta: MessageMeta = { ...(step.continueTarget?.meta ?? {}), name: speaker.name, model: connection.model }
  delete meta.error
  let status: 'done' | 'aborted' | 'error' = 'done'
  let errorEvent: GenerateEvent | undefined
  let toolCalls: ToolCall[] = []
  let requestBody: Record<string, unknown> | null = null
  let report: unknown = null
  let loreId: string | null = null
  let lastFlush = Date.now()

  try {
    const assembled = await assembleWithVectors(
      ctx,
      {
        instruction: step.instruction,
        type: step.type,
        speakerId: speaker.id,
        leafId: step.continueTarget ? step.continueTarget.id : step.parentId,
        enabledTools,
      },
      signal,
    )
    meta.lore = {
      activated: assembled.report.worldInfo.filter((entry) => entry.activated).map((entry) => entry.entryId),
      automationIds: [
        ...new Set(
          assembled.input.lore.entries
            .filter((entry) => assembled.report.worldInfo.some((item) => item.entryId === entry.id && item.activated))
            .map((entry) => entry.automationId.trim())
            .filter(Boolean),
        ),
      ],
    }
    report = assembled.report
    loreId = loreBackgroundId(assembled.report.worldInfo, ctx.loreEntries)
    const images = await resolveImages(assembled.messages, ctx.preset.samplers.imageMaxSize)
    signal.throwIfAborted()
    const body = buildRequestBody({
      images,
      model: connection.model,
      messages: assembled.messages,
      samplers: ctx.preset.samplers,
      ...(enabledTools.length
        ? {
            tools: toOpenAITools([], job.chatId, speaker.id).filter((item) =>
              enabledTools.includes(item.function.name),
            ),
          }
        : {}),
    })
    requestBody = redactImages(body, images)
    for await (const chunk of chatCompletion({
      connection: toLlmConnection(connection),
      body,
      signal,
    })) {
      signal.throwIfAborted()
      if (chunk.text) current.content += chunk.text
      if (chunk.reasoning) current.reasoning += chunk.reasoning
      if (chunk.finishReason) meta.finishReason = chunk.finishReason
      if (chunk.usage) meta.usage = chunk.usage
      if (chunk.toolCalls) toolCalls = chunk.toolCalls
      if (chunk.text || chunk.reasoning) {
        emit(job, { type: 'delta', text: chunk.text ?? '', ...(chunk.reasoning ? { reasoning: chunk.reasoning } : {}) })
      }
      if (Date.now() - lastFlush > FLUSH_INTERVAL_MS) {
        db.update(messages).set({ content: current.content }).where(eq(messages.id, messageId)).run()
        lastFlush = Date.now()
      }
    }
  } catch (e) {
    if (!signal.aborted) {
      status = 'error'
      meta.error = e instanceof Error ? e.message : String(e)
      errorEvent = { type: 'error', code: (e as { code?: string }).code ?? 'GENERATION_FAILED', message: meta.error }
      emit(job, errorEvent)
    }
  }

  if (job.deleted) signal.throwIfAborted()
  if (signal.aborted) status = 'aborted'

  // 3. 收尾：扩展处理输出 → 记日志 → 写库
  let content = current.content
  if (status === 'done') content = runTransform('transformOutput', content, job.chatId)
  meta.durationMs = Date.now() - started
  if (current.reasoning) meta.reasoning = current.reasoning
  if (status === 'done' && toolCalls.length) meta.toolCalls = toolCalls
  else delete meta.toolCalls

  const generated = content.slice(base.length)
  meta.logId = insertLog({
    chatId: job.chatId,
    messageId,
    kind: 'generation',
    status: status === 'done' ? 'ok' : status,
    model: connection.model,
    durationMs: meta.durationMs,
    summary:
      status === 'error'
        ? (meta.error ?? '')
        : t('{name}：{text}', { name: speaker.name, text: generated.slice(0, 60).replace(/\s+/g, ' ') }),
    request: requestBody,
    response: {
      content: generated,
      reasoning: current.reasoning || undefined,
      finishReason: meta.finishReason,
      usage: meta.usage,
      toolCalls: toolCalls.length ? toolCalls : undefined,
    },
    report,
  })

  // 续写失败时保留原文，状态恢复为 done，免得原来好好的消息变成「失败」
  if (step.continueTarget && status === 'error') {
    content = step.continueTarget.content
    status = 'done'
  }
  // 续写期间原消息的 CG 可能已经完成，落库时合并最新附件和排除标记。
  const latestMeta = loadMessage(messageId).meta
  if (step.continueTarget) {
    meta.cg = latestMeta.cg
    meta.images = latestMeta.images
  }
  if (latestMeta.excluded === true) meta.excluded = true
  else delete meta.excluded
  const afterCommit = db.transaction(() => {
    db.update(messages)
      .set({
        content,
        status,
        meta: applyStageParse(job.chatId, { role: 'assistant', status, parentId: step.parentId, meta }, content),
      })
      .where(eq(messages.id, messageId))
      .run()
    return job.hooks?.saved?.(loadMessage(messageId))
  })
  try {
    afterCommit?.()
  } catch (error) {
    logError('generation saved callback', error)
  }
  if (status === 'done' && !errorEvent && !signal.aborted) {
    classifyMessage(messageId)
    if (!toolCalls.length) {
      try {
        await applyAutomaticBackground(job.chatId, messageId, loreId, !step.continueTarget, signal)
      } catch (error) {
        if (!signal.aborted) logError(t('自动选择背景失败'), error)
      }
    }
  }
  if (job.deleted) signal.throwIfAborted()
  job.current = null
  const message = loadMessage(messageId)
  emitServerEvent({ type: 'message:saved', message })
  emit(job, { type: 'done', message })
  return { message, toolCalls: status === 'done' ? toolCalls : [], ...(errorEvent ? { error: errorEvent } : {}) }
}

// ---------------------------------------------------------------------------
// 代写：让 AI 替用户写一条，只推送文本，不入库
// ---------------------------------------------------------------------------

export async function* impersonate(chatId: string, signal: AbortSignal): AsyncGenerator<ImpersonateEvent> {
  const ctx = loadGenerationContext(chatId, { requireConnection: true })
  const connection = ctx.connection as NonNullable<GenerationContext['connection']>
  // 群聊里代写时，{{char}} 用最后一位发言的角色
  const last = ctx.chat.activeLeafId ? loadMessage(ctx.chat.activeLeafId) : null
  const lastSpeaker = last?.speakerId && ctx.members.some((m) => m.id === last.speakerId) ? last.speakerId : null
  const { messages: prompt, report } = await assembleWithVectors(ctx, {
    type: 'impersonate',
    speakerId: lastSpeaker ?? (ctx.members[0]?.id as string),
    leafId: ctx.chat.activeLeafId,
    toolsEnabled: false,
  })
  const images = await resolveImages(prompt, ctx.preset.samplers.imageMaxSize)
  const body = buildRequestBody({ model: connection.model, messages: prompt, samplers: ctx.preset.samplers, images })
  const started = Date.now()
  let text = ''
  let status: 'ok' | 'error' | 'aborted' = 'ok'
  let error = ''
  try {
    for await (const chunk of chatCompletion({
      connection: toLlmConnection(connection),
      body,
      signal,
    })) {
      if (chunk.text) {
        text += chunk.text
        yield { type: 'delta', text: chunk.text }
      }
    }
  } catch (e) {
    if (signal.aborted) status = 'aborted'
    else {
      status = 'error'
      error = e instanceof Error ? e.message : String(e)
      yield { type: 'error', code: (e as { code?: string }).code ?? 'GENERATION_FAILED', message: error }
    }
  } finally {
    insertLog({
      chatId,
      kind: 'impersonate',
      status,
      model: connection.model,
      durationMs: Date.now() - started,
      summary: status === 'error' ? error : t('代写：{text}', { text: text.slice(0, 60) }),
      request: redactImages(body, images),
      response: { content: text },
      report,
    })
  }
  yield { type: 'complete' }
}
