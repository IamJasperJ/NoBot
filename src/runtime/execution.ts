import { type AssistantMessage, contentText, type UserMessage } from '@earendil-works/pi-ai'
import type { PlayerMessage } from '../chats/images.ts'
import { localReply, type Reply } from '../chats/message.ts'
import { withSpeaker } from '../chats/participant.ts'
import type { ChatStore } from '../chats/store.ts'
import type { GenerationOutcome, SpeakerContext } from '../hooks/bus.ts'
import { DomainError } from '../i18n/index.ts'
import { isDraft } from '../play/plan.ts'
import type { PromptReport } from '../prompt/compile.ts'
import { capturePrefix } from '../prompt/prefix.ts'
import { runSteps } from '../prompt/work.ts'
import { type connectModel, createChatAgent, generationStream, readReply } from './agent.ts'
import { GenerationDeadline } from './deadline.ts'
import { GenerationTrace } from './diagnostics.ts'
import { checkModelReply, ReplyStream } from './model-output.ts'

import type { PreparedTurn } from './preparation.ts'
export interface Generation {
  model: string
  speakerName?: string
  speakerId?: string
  index?: number
  count?: number
  startedAt: number
  finishedAt?: number
  outcome?: GenerationOutcome
  runId: string
  speaker?: SpeakerContext
  turns: number
  swipeTarget?: { id: number; revision: number }
  toolCalls: number
  toolRounds: number
  requests: number
}

export interface TurnSpeaker {
  id?: string
  name?: string
  index: number
  count: number
}

// Own the mutable Pi callbacks for this session. Speaker-scoped bindings are released in finally.
export class SpeakerExecution {
  readonly agent: ReturnType<typeof createChatAgent>
  readonly trace = new GenerationTrace()
  private generation?: Generation
  private readonly store: ChatStore
  private readonly stop: (reason: 'timeout') => void
  readonly replyListeners = new Set<(text: string) => void>()
  readonly textListeners = new Set<(text: string) => void>()
  private stream?: ReplyStream
  private deadline?: GenerationDeadline
  private activeRequest?: { report: PromptReport; validate: (message: AssistantMessage) => void }
  readonly promptListeners = new Set<(report: PromptReport) => void>()
  readonly speakerListeners = new Set<(event: TurnSpeaker) => void>()

  constructor(store: ChatStore, stop: (reason: 'timeout') => void) {
    this.agent = createChatAgent(store.catalog)
    this.store = store
    this.stop = stop
    this.agent.onResponse = ({ status }) => this.trace.response(status)
    let block = ''
    this.agent.subscribe((event) => {
      const run = this.generation
      if (!run || run.finishedAt !== undefined) return
      if (event.type === 'message_update') {
        this.deadline?.observe(event.assistantMessageEvent)
        this.trace.delta(event.assistantMessageEvent.type)
      }
      if (
        event.type === 'tool_execution_start' ||
        event.type === 'tool_execution_end' ||
        (event.type === 'tool_execution_update' && event.partialResult != null)
      )
        this.deadline?.local()
      if (event.type === 'message_end' && event.message.role === 'assistant' && run.speaker && this.activeRequest) {
        this.deadline?.local()
        const { report, validate } = this.activeRequest
        this.activeRequest = undefined
        this.trace.received(event.message)
        const metrics = this.trace.snapshot()
        report.sent = metrics.sent ?? report.sent
        report.received = metrics.received
        report.timing = metrics.timing
        const { input: inputTokens, output: outputTokens, cacheRead, cacheWrite } = event.message.usage
        const usage = { inputTokens, outputTokens, cacheRead, cacheWrite }
        report.usage =
          metrics.reasoningTokens === undefined ? usage : { ...usage, reasoningTokens: metrics.reasoningTokens }
        const hooks = this.store.hooks
        if (hooks.has('request.finished'))
          hooks.emit('request.finished', {
            ...run.speaker,
            runId: run.runId,
            request: run.requests,
            stopReason: event.message.stopReason,
            ...usage,
          })
        // Pi awaits message_end before dispatching the first tool in a batch.
        validate(event.message)
      }
      if (event.type === 'message_end' || event.type === 'turn_start') block = ''
      if (
        event.type === 'message_update' &&
        this.stream &&
        (this.textListeners.size || this.store.hooks.has('generation.text'))
      ) {
        const part = event.assistantMessageEvent
        if (part.type === 'text_delta') {
          block += part.delta
          this.streamText(part.delta)
        } else if (part.type === 'text_end') {
          // Some providers send the complete content only when the block ends.
          if (part.content.startsWith(block) && part.content.length > block.length)
            this.streamText(part.content.slice(block.length))
          block = ''
        }
      }
      if (event.type === 'turn_start') run.turns++
      if (event.type === 'tool_execution_start') {
        run.toolCalls++
        if (run.speaker && this.store.hooks.has('tool.started'))
          this.store.hooks.emit('tool.started', { ...run.speaker, runId: run.runId, name: event.toolName })
      }
      if (event.type === 'tool_execution_end' && run.speaker && this.store.hooks.has('tool.finished'))
        this.store.hooks.emit('tool.finished', {
          ...run.speaker,
          runId: run.runId,
          name: event.toolName,
          failed: event.isError,
        })
    })

    this.agent.finishTurn = ({ toolResults }) => {
      const run = this.generation
      if (!run) return
      if (run.outcome) return { action: 'end' }
      if (toolResults.length) run.toolRounds++
      if (run.toolRounds >= 3) {
        run.outcome = 'limit'
        return { action: 'end' }
      }
    }
  }

  private streamText(delta: string) {
    const text = this.stream?.append(delta)
    if (text) this.publishText(text)
  }

  private publishText(text: string) {
    const run = this.generation
    if (run?.speaker && this.store.hooks.has('generation.text'))
      this.store.hooks.emit('generation.text', { ...run.speaker, runId: run.runId, text, buffered: !this.stream })
    for (const listener of this.textListeners) listener(text)
  }

  // Install the speaker's Pi callbacks only for this invocation, including its tool continuations.
  async runSpeaker(
    run: Generation,
    turn: PreparedTurn,
    index: number,
    auth: Awaited<ReturnType<typeof connectModel>>,
    signal: AbortSignal,
  ) {
    const { input, plan, compile, speakerContext, check, flow } = turn
    const { runId, model } = run
    const speakers = plan.speakers[index]!
    const draft = isDraft(input)
    const hooks = this.store.hooks
    const beforeTool = this.agent.beforeToolCall
    const tools = this.agent.state.tools
    const system = this.agent.state.messages[0]!
    const speaker = input.type === 'impersonate' ? speakers.user : speakers.assistant
    run.speakerId = speaker?.id
    run.speakerName = speaker?.data.name
    run.index = index
    run.count = plan.speakers.length
    run.toolRounds = 0
    run.requests = 0
    this.trace.reset(index === 0 ? run.startedAt : performance.now())
    const toolStart = run.toolCalls
    run.speaker = Object.freeze(speakerContext(index))
    const target = { ...run.speaker, runId }
    const deadline = new GenerationDeadline(
      auth.model.timeouts,
      (timeout) => {
        this.trace.timeout(timeout)
        this.stop('timeout')
      },
      () => this.trace.firstOutput(),
    )
    this.generation = run
    this.deadline = deadline
    let completed = false
    try {
      if (hooks.has('speaker.started')) hooks.emit('speaker.started', { ...run.speaker, runId, count: run.count })
      for (const listener of this.speakerListeners)
        listener({ id: run.speakerId, name: run.speakerName, index, count: run.count })
      checkOutcome(run)
      const fresh = index === 0 && input.type === 'ask'
      const filter = draft ? undefined : flow.reply(run.speaker)
      const gated = !draft && flow.matching('commit', target).length > 0
      const {
        prompt,
        generation,
        sample,
        extensions,
        variables,
        renderer,
        text,
        originalQuestion,
        previous,
        prepareOutput,
      } = await runSteps(compile(index, this.agent.state.messages, run.speaker), signal, check)
      this.agent.state.messages = previous
      const start = previous.length
      const continuing = plan.parent !== undefined && previous.at(-1)?.role === 'user'
      let output: ReturnType<typeof prepareOutput>
      let guardError: unknown
      const { stream, alternatives } = generationStream(
        generation,
        prompt.policy,
        auth,
        this.trace,
        (error, status) => {
          this.trace.response(status)
          guardError = error
        },
        deadline,
      )
      this.agent.streamFunction = stream
      this.agent.state.thinkingLevel = generation.thinking
      const validate = (message: AssistantMessage) => {
        try {
          checkModelReply(message, this.agent.state.tools, alternatives)
        } catch (error) {
          // Pi converts listener failures to generic error messages. Retain the original domain error.
          guardError = error
          throw error
        }
      }
      if (prompt.prepare) {
        await prompt.prepare(signal)
        check()
      }
      if (hooks.has('lore.activated')) hooks.emit('lore.activated', { ...target, keys: Object.freeze(prompt.loreKeys) })
      const fail = (error: unknown) => {
        guardError ??= error
        this.agent.abort()
      }
      if (extensions) {
        this.agent.state.tools = [...tools, ...extensions.bind(runId, signal, fail)]
        this.agent.state.messages[0] = extensions.system
      }
      if (flow.has('tool'))
        this.agent.beforeToolCall = async (ctx, piSignal) => {
          try {
            await flow.allow('tool', { ...target, name: ctx.toolCall.name }, signal)
            check()
            return beforeTool?.(ctx, piSignal)
          } catch (error) {
            fail(error)
            return { block: true, terminate: true, reason: 'Tool execution was denied.' }
          }
        }
      checkOutcome(run)
      const reports: PromptReport[] = []
      let loreEffects: Reply['loreEffects']
      // Append only this speaker's tool steps after the first call.
      // This avoids repeating prompts or exposing another speaker's tool results.
      const offset = start + Number(fresh)
      this.agent.transformContext = async (messages) => {
        checkOutcome(run)
        this.trace.request(run.requests + 1, run.requests ? undefined : prompt.loreMs)
        try {
          const {
            messages: wire,
            effects,
            report,
          } = await runSteps(prompt.render(messages.slice(offset)), signal, check)
          // Resolve once after request hooks have finalized the stop strings. Tool rounds share the policy.
          if (!run.requests) {
            output = prepareOutput()
            if (draft || (!filter && !gated && !extensions && !tools.length)) this.stream = new ReplyStream(output)
          }
          const request = { ...target, request: run.requests + 1, model, tokens: report.tokens }
          if (flow.has('request')) {
            await flow.allow('request', request, signal)
            check()
          }
          checkOutcome(run)
          run.requests++
          loreEffects = effects
          const receipt = { ...report, speakerId: run.speakerId }
          if (!draft) {
            const key = await this.store.catalog.vault.promptKey()
            checkOutcome(run)
            capturePrefix(receipt, wire, key)
          }
          this.activeRequest = { report: receipt, validate }
          reports.push(receipt)
          for (const listener of this.promptListeners) listener(receipt)
          if (hooks.has('request.started'))
            hooks.emit('request.started', { ...request, tokenSource: report.tokenSource })
          return turn.toWire(wire)
        } catch (error) {
          // Preserve local validation errors before Pi wraps them as generic model failures.
          guardError = error
          throw error
        }
      }
      if (continuing) await this.agent.continue()
      // Use the compiled messages for follow-ups, continuations, and drafts without inventing player input.
      else if (text !== undefined) await this.agent.prompt(text)
      else await this.agent.prompt([])
      checkOutcome(run)
      if (guardError) throw guardError
      const last = this.agent.state.messages.at(-1)
      if (last?.role !== 'assistant') throw new DomainError('MISSING_ASSISTANT_MESSAGE')
      if (last.stopReason === 'error') sample?.reset()
      const result = readReply(last, auth.oauth, this.trace)
      let reply = result.reply
      const original = result.text
      // Use the same processing and diagnostics for every visible alternative.
      const expand =
        draft && !output
          ? undefined
          : (value: string) => {
              const cleaned = output ? output.clean(value) : value
              if (output && !cleaned.trim()) throw new DomainError('EMPTY_PROCESSED_REPLY')
              return draft ? cleaned : renderer.message(cleaned, 'assistant', run.speakerId)
            }
      const { source, final } = this.trace.render(original, filter, expand)
      if (final !== original) {
        reply = { ...reply, content: [{ type: 'text', text: final }] }
        delete reply.responseId
        this.agent.state.messages[this.agent.state.messages.length - 1] = reply
      }
      checkOutcome(run)
      if (gated) {
        await flow.allow('commit', { ...target, text: contentText(reply.content) }, signal)
        checkOutcome(run)
        check()
      }
      const siblings = []
      for (const alternative of alternatives) {
        const { source: raw, final: text } = this.trace.render(alternative.text, filter, expand)
        if (gated) {
          await flow.allow('commit', { ...target, text }, signal)
          checkOutcome(run)
          check()
        }
        // The provider reports combined usage once on the selected reply.
        const step = localReply(text, reply.timestamp)
        step.provider = reply.provider
        step.api = reply.api
        step.model = reply.model
        step.stopReason = alternative.truncated ? 'length' : 'stop'
        siblings.push({ steps: [step], original: raw === text ? undefined : raw })
      }
      const remainder = this.stream ? this.stream.finish(result.reply.content) : final
      if (remainder) this.publishText(remainder)
      for (const listener of this.replyListeners) listener(final)
      checkOutcome(run)
      let question: PlayerMessage | undefined
      const added = this.agent.state.messages.slice(start)
      if (added[0]?.role === 'user') {
        const user = added.shift() as UserMessage
        if (fresh && text !== undefined)
          question = {
            ...user,
            content: text,
            ...(input.files && { files: input.files }),
            ...(input.images && { images: input.images }),
          }
      }
      this.agent.state.messages.splice(
        start,
        this.agent.state.messages.length - start,
        ...(question ? [withSpeaker(question, speakers.user?.data.name)] : []),
        ...added.map((step) => withSpeaker(step, run.speakerName, run.speakerId)),
      )

      if (sample && reports.length === 1) sample.observe(reports[0]!)
      completed = true
      return {
        question,
        originalQuestion,
        reply,
        record: {
          speaker,
          steps: added,
          separator: generation.completion.continuePostfix,
          promptState: prompt.state,
          reports,
          siblings,
          original: source === final ? undefined : source,
          loreEffects,
          variableWrites: variables?.writes,
        },
      }
    } finally {
      this.generation = undefined
      deadline.close()
      this.deadline = undefined
      this.stream = undefined
      this.activeRequest = undefined
      this.agent.beforeToolCall = beforeTool
      this.agent.transformContext = undefined
      if (this.agent.state.tools !== tools) this.agent.state.tools = tools
      this.agent.state.messages[0] = system
      if (hooks.has('speaker.finished'))
        hooks.emit('speaker.finished', {
          ...target,
          requests: run.requests,
          toolCalls: run.toolCalls - toolStart,
          outcome: completed ? 'completed' : (run.outcome ?? 'failed'),
        })
    }
  }
}
export function checkOutcome(run: Generation) {
  if (run.outcome === 'timeout') throw new DomainError('GENERATION_TIMEOUT')
  if (run.outcome === 'limit') throw new DomainError('TOOL_ROUND_LIMIT')
  if (run.outcome === 'cancelled') throw new DomainError('GENERATION_CANCELLED')
}
