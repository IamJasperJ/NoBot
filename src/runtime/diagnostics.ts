import type { AssistantMessage } from '@earendil-works/pi-ai'
import { effortLevels } from '../../shared/endpoints.ts'
import type { GenerationDiagnostic, WireRequest, WireResponse } from '../../shared/generation.ts'
import { DomainError, type Translator } from '../i18n/index.ts'
import type { PromptReport } from '../prompt/compile.ts'
import { newResponse, observeEvent } from '../providers/wire.ts'

type Metrics = Omit<GenerationDiagnostic, 'code' | 'elapsedMs' | 'model'>

function count(value: number | undefined) {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

// Use only the configured model identifier. Provider-supplied model names and error bodies are untrusted.
export function diagnosticModel(model: string, redactKeys: (text: string) => string) {
  if (model.length > 200 || !/^[\w.-]+\/[\w.@:+/-]+$/.test(model) || model.includes('://')) return
  if (/(?:^|\/)(?:sk-|Bearer[-_]|eyJ)|[A-Za-z0-9_]{48,}/i.test(model)) return
  return redactKeys(model) === model ? model : undefined
}

// A speaker can make several requests. Only counters from the current request survive a failure.
export class GenerationTrace {
  private values: Metrics = { stage: 'setup' }

  private started = performance.now()
  private dispatched?: number
  private first?: number
  private loreMs?: number

  reset(started = performance.now()) {
    this.started = started
    this.values = { stage: 'setup' }
  }

  request(number: number, loreMs?: number) {
    if (number > 1) this.started = performance.now()
    this.dispatched = this.first = undefined
    this.loreMs = loreMs
    this.values = { stage: 'request', request: number }
  }

  dispatch() {
    this.dispatched = performance.now()
  }

  firstOutput() {
    this.first ??= performance.now()
  }

  timeout(timeout: NonNullable<GenerationDiagnostic['timeout']>) {
    this.values.timeout = timeout
  }

  sent(request: WireRequest) {
    this.values.sent = request
  }

  receiving(response: WireResponse) {
    this.values.received = response
  }

  event(payload: unknown, api: string) {
    this.values.received ??= newResponse(api === 'openai-completions' ? 'sse' : 'events')
    observeEvent(this.values.received, payload, api)
  }

  delta(type: string) {
    if (type === 'text_delta') this.values.textDeltas = (this.values.textDeltas ?? 0) + 1
    if (type === 'thinking_delta') this.values.thinkingDeltas = (this.values.thinkingDeltas ?? 0) + 1
  }

  response(status?: number) {
    if (status === undefined || !Number.isInteger(status) || status < 100 || status >= 600) return
    this.values.providerStatus = status
    this.values.stage = status >= 200 && status < 300 ? 'response' : 'request'
  }

  received(message: AssistantMessage) {
    if (this.dispatched !== undefined) {
      const end = performance.now()
      const first = this.values.received?.format === 'json' ? undefined : this.first
      this.values.timing = {
        prepareMs: Math.round(this.dispatched - this.started),
        loreMs: this.loreMs,
        waitMs: Math.round((first ?? end) - this.dispatched),
        receiveMs: first === undefined ? undefined : Math.round(end - first),
      }
    }
    const { content, usage, stopReason, rawStopReason } = message
    const native = rawStopReason === 'content_filter' || rawStopReason === 'network_error' ? rawStopReason : undefined
    if (native || (stopReason !== 'error' && stopReason !== 'aborted')) this.values.stage = 'response'
    this.values.stopReason = native ?? stopReason
    let text = 0
    let thinking = 0
    for (const block of content) {
      if (block.type === 'text') text += block.text.length
      if (block.type === 'thinking') thinking += block.thinking.length
    }
    if (
      stopReason === 'error' &&
      this.values.received &&
      message.errorMessage?.includes('malformed server-sent event JSON')
    )
      this.values.received.invalidEvents++
    this.values.textChars = text
    this.values.thinkingChars = thinking
    // Pi initializes usage to zero even when an HTTP error has no usage record.
    if (usage.input || usage.output || usage.cacheRead || usage.cacheWrite || usage.reasoning) {
      this.values.inputTokens = count(usage.input)
      this.values.outputTokens = count(usage.output)
      this.values.reasoningTokens = count(usage.reasoning)
      this.values.cacheRead = count(usage.cacheRead)
      this.values.cacheWrite = count(usage.cacheWrite)
    }
  }

  render(text: string, filter?: (text: string) => string, expand?: (text: string) => string) {
    this.values.textChars = text.length
    this.values.filteredChars = undefined
    this.values.finalChars = undefined
    this.values.stage = 'filter'
    const source = filter ? filter(text) : text
    this.values.filteredChars = source.length
    this.values.stage = 'macros'
    const final = expand ? expand(source) : source
    this.values.finalChars = final.length
    if (!final.trim()) throw new DomainError('EMPTY_MACRO_REPLY')
    this.values.stage = 'commit'
    return { source, final }
  }

  snapshot(): Metrics {
    const { received } = this.values
    return { ...this.values, ...(received && { received: { ...received } }) }
  }
}

// Never surface provider text. A response can echo a prompt, a credential
// or an unrelated customer's error, even when the HTTP status is 400.
export function requestRejection(status: number | undefined, error?: string) {
  if ((status !== 400 && status !== 422) || !error) return
  const reason = error.slice(0, 4096).toLowerCase()
  if (
    /does not support (?:assistant (?:message )?)?prefill|must end with (?:a )?["']?user["']? (?:message|turn)|last message.{0,48}must be.{0,12}user/.test(
      reason,
    )
  )
    return new DomainError('MODEL_ASSISTANT_END')
  if (/temperature.{0,32}(?:range|between).{0,12}0(?:\.\.| to | and |,\s*)1/.test(reason))
    return new DomainError('MODEL_TEMPERATURE_RANGE')
  const list =
    /(?:level|effort).{0,80}(?:not supported|unsupported).{0,24}valid levels:\s*([a-z]+(?:\s*,\s*[a-z]+)*)/.exec(
      reason,
    )?.[1]
  if (list) {
    const given = new Set(list.split(/\s*,\s*/))
    const levels = effortLevels.filter((v) => given.has(v))
    if (levels.length && levels.length === given.size)
      return new DomainError('MODEL_REASONING_LEVELS', { levels: levels.join(', ') })
  }
  const field =
    /(?:^|[^\w])(temperature|top_p|top_k|reasoning_effort|include_reasoning|frequency_penalty|presence_penalty|seed|stream_options|max_tokens|max_completion_tokens|prefix|reasoning|thinking)\b.{0,25}(?:deprecated|not supported|unsupported|not allowed)/.exec(
      reason,
    )?.[1]
  if (field) return new DomainError('MODEL_PARAMETER_UNSUPPORTED', { parameter: field })
}

function providerMessage(status: number | undefined, t: Translator) {
  switch (status) {
    case 400:
    case 422:
      return t('模型服务拒绝了请求，请检查上下文长度、最大回复、模型名称和采样参数。')
    case 401:
      return t('模型服务认证失败，请检查密钥或重新登录。')
    case 402:
      return t('模型服务余额或配额不足，请检查账户。')
    case 403:
      return t('当前账户无权使用此模型，请检查访问权限。')
    case 404:
      return t('找不到请求的模型或接口，请检查连接地址和模型名称。')
    case 413:
      return t('请求内容过大，请缩短上下文或减少附件。')
    case 429:
      return t('模型服务限制了请求，请稍后重试或检查配额。')
    case 408:
    case 504:
      return t('模型服务或网关超时，请稍后重试。')
    default:
      if (status && status >= 500) return t('模型服务暂时不可用，请稍后重试。')
      return t('请求模型失败，请检查连接和服务状态。')
  }
}

export function failureMessage(
  error: unknown,
  details: GenerationDiagnostic,
  t: Translator,
  redactKeys: (text: string) => string,
  report?: PromptReport,
) {
  if (error instanceof DomainError) {
    if (
      error.code === 'MODEL_OUTPUT_LIMIT' &&
      details.outputTokens &&
      details.reasoningTokens === details.outputTokens &&
      !details.textChars
    )
      return t('模型将全部 {tokens} 个输出 token 用于推理，没有生成正文。请关闭推理或提高本次输出上限。').replace(
        '{tokens}',
        String(details.outputTokens),
      )
    if (error.code === 'GENERATION_TIMEOUT' && details.timeout) {
      const { phase, seconds } = details.timeout
      const message = {
        first: '等待 {seconds} 秒仍未收到首次流式输出，已停止本次生成。',
        idle: '流式回复连续 {seconds} 秒没有新进展，已停止本次生成。',
        buffered: '非流式请求在 {seconds} 秒内未收到完整回复，已停止本次生成。',
        local: '本地处理连续 {seconds} 秒没有新进展，已停止本次生成。',
      }
      return t(message[phase]).replace('{seconds}', String(seconds))
    }
    if (error.code === 'MODEL_REQUEST_FAILED') return providerMessage(details.providerStatus, t)
    if (
      error.code === 'MODEL_TOOL_MARKUP' &&
      report?.placements.some((p) => p.id === 'continuePrefill' && p.role === 'assistant')
    )
      return t(
        '模型把工具调用写进了续写正文，原回复未修改。可在「生成设置 → 补全请求」中关闭「续写时使用上一条回复预填」后重试。',
      )
    if (details.stage === 'filter' && error.code === 'INVALID_HOOK_RESULT')
      return t('回复处理插件返回了无效内容，请检查插件。')
    return redactKeys(t(error)).slice(0, 500)
  }
  if (error instanceof Error && (error.message.includes('SQLITE') || error.message.includes('constraint failed')))
    return t('数据库写入失败，请刷新后重试。')
  return t('请求失败，请重试。')
}
