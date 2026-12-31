import type { AgentTool } from '@earendil-works/pi-agent-core'
import { type AssistantMessage, contentText, validateToolArguments } from '@earendil-works/pi-ai'
import { DomainError } from '../i18n/index.ts'
import type { Alternative } from '../providers/completions.ts'
import type { OutputPolicy } from './output-policy.ts'

// Recognize protocol boundaries independently of provider error wording.
// Text in a Markdown code example is literal. Never interpret text as an executable call.
const delimiter =
  /<\/?(?:(?:tool|function)_calls?|[|｜]dsml[|｜]function_calls|[|｜]tool[_▁]calls?[_▁](?:begin|start|end)[|｜])(?=[\s/>]|$)/iu
// Longest possible delimiter including the lookahead, with room for a closing slash.
const prefixLimit = '</｜DSML｜function_calls>'.length
const markup = /\\[\s\S]|`+|^ {0,3}~{3,}|</gm

export function checkModelText(text: string) {
  if (!delimiter.test(text)) return
  let quote = ''
  for (const match of text.matchAll(markup)) {
    const token = match[0].trimStart()
    if (token.startsWith('\\')) continue
    if (token === '<') {
      if (!quote && text.slice(match.index, match.index + prefixLimit).search(delimiter) === 0)
        throw new DomainError('MODEL_TOOL_MARKUP')
    } else if (!quote) quote = token
    else if (token === quote || (quote.length >= 3 && token.startsWith(quote))) quote = ''
  }
}

// Only retain a possible split delimiter. If one appears, wait for the completed message
// before showing the remainder so that examples can still be displayed verbatim.
export class ReplyStream {
  private readonly project
  constructor(policy?: OutputPolicy) {
    this.project = policy?.stream()
  }
  private tail = ''
  private paused = false
  private published = 0

  append(delta: string) {
    if (this.paused || !delta) return ''
    const text = this.tail + delta
    let end = text.search(delimiter)
    if (end >= 0) this.paused = true
    else {
      const open = text.lastIndexOf('<')
      end = open >= 0 && text.length - open < prefixLimit && !text.includes('>', open) ? open : text.length
    }
    this.tail = this.paused ? '' : text.slice(end)
    this.published += end
    const chunk = text.slice(0, end)
    return this.project ? this.project(chunk) : chunk
  }

  finish(content: AssistantMessage['content']) {
    // Streaming events concatenate blocks without the formatting newlines used by the transcript.
    const rest = this.paused ? contentText(content, '').slice(this.published) : this.tail
    return this.project ? this.project(rest, true) : rest
  }
}

// Validate the whole response before any tool, reply hook or sibling can have side effects.
export function checkModelReply(
  reply: AssistantMessage,
  tools: readonly AgentTool[] = [],
  alternatives: readonly Alternative[] = [],
) {
  if (reply.stopReason === 'aborted' || reply.stopReason === 'error') return
  checkModelText(contentText(reply.content, ''))
  for (const candidate of alternatives) checkModelText(candidate.text)
  const calls = reply.content.filter((part) => part.type === 'toolCall')
  if (!calls.length) {
    if (reply.stopReason === 'toolUse') throw new DomainError('MODEL_INVALID_TOOL_CALL')
    return
  }
  if (reply.stopReason === 'length') throw new DomainError('MODEL_TRUNCATED_TOOL_CALL')
  const ids = new Set<string>()
  for (const call of calls) {
    if (
      typeof call.id !== 'string' ||
      !call.id.trim() ||
      ids.has(call.id) ||
      typeof call.name !== 'string' ||
      !call.name.trim() ||
      call.argumentsError !== undefined
    )
      throw new DomainError('MODEL_INVALID_TOOL_CALL')
    ids.add(call.id)
    const tool = tools.find((item) => item.name === call.name)
    if (!tool) throw new DomainError('MODEL_UNKNOWN_TOOL')
    // Pi owns custom argument preparation. Never invoke a third-party preparer twice.
    if (tool.prepareArguments) continue
    try {
      validateToolArguments(tool, call)
    } catch {
      // The library error includes the full argument payload.
      throw new DomainError('MODEL_INVALID_TOOL_CALL')
    }
  }
}
