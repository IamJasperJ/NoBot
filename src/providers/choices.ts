import { DomainError } from '../i18n/index.ts'
import { record } from './compatibility.ts'

export type Alternative = { text: string; truncated: boolean }

export function alternative(text: string | null | undefined, finish: unknown): Alternative {
  if (!text?.trim() || (finish != null && finish !== 'stop' && finish !== 'length'))
    throw new DomainError('INVALID_COMPLETION')
  return { text, truncated: finish === 'length' }
}

// Bound individual events, not the entire stream. A proxy may split UTF-8, CRLF or a data field at any byte.
async function* eventData(body: NonNullable<Response['body']>) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let line = ''
  let data = ''
  let cr = false
  for await (const bytes of body) {
    const text = decoder.decode(bytes, { stream: true })
    let start = 0
    for (let i = 0; i < text.length; i++) {
      const char = text[i]
      const paired = cr && char === '\n'
      cr = char === '\r'
      if (!cr && char !== '\n') continue
      if (!paired) {
        line += text.slice(start, i)
        if (data.length + line.length > 1024 * 1024) throw new DomainError('INVALID_COMPLETION')
        if (!line) {
          if (data) yield data.slice(0, -1)
          data = ''
        } else if (line.startsWith('data:')) data += `${line.slice(line[5] === ' ' ? 6 : 5)}\n`
        line = ''
      }
      start = i + 1
    }
    line += text.slice(start)
    if (data.length + line.length > 1024 * 1024) throw new DomainError('INVALID_COMPLETION')
  }
  decoder.decode()
  if (line || data) throw new DomainError('MODEL_STREAM_INTERRUPTED')
}

interface ChoiceStream {
  count: number
  alternatives: Alternative[]
  progress?: () => void
  invalid?: (error: DomainError, status: number) => void
}

// Pi owns a single assistant turn. Route choice zero and shared usage to Pi, and publish the
// ordered siblings together only when the entire stream has completed successfully.
export function primaryStream(response: Response, options: ChoiceStream) {
  const { count, alternatives, progress, invalid } = options
  const states = Array.from({ length: count }, () => ({ text: '', finish: null as string | null, size: 0 }))
  async function* route() {
    try {
      if (!response.body) throw new DomainError('INVALID_COMPLETION')
      for await (const data of eventData(response.body)) {
        if (data === '[DONE]') break
        const event = record(JSON.parse(data))
        if (!event || event.error || !Array.isArray(event.choices) || event.choices.length > count)
          throw new DomainError('INVALID_COMPLETION')
        let primary: unknown
        let seen = 0
        for (const choice of event.choices) {
          const index = choice?.index
          if (!Number.isInteger(index) || index < 0 || index >= count || seen & (1 << index))
            throw new DomainError('INVALID_COMPLETION')
          seen |= 1 << index
          const state = states[index]!
          const delta = record(choice.delta)
          const content = delta?.content ?? ''
          if (
            state.finish ||
            typeof content !== 'string' ||
            state.size + content.length > 80000 ||
            delta?.function_call ||
            (delta?.tool_calls != null && (!Array.isArray(delta.tool_calls) || delta.tool_calls.length))
          )
            throw new DomainError('INVALID_COMPLETION')
          state.size += content.length
          const reason = choice.finish_reason
          if (reason === 'network_error') throw new DomainError('MODEL_STREAM_INTERRUPTED')
          if (reason === 'content_filter') throw new DomainError('MODEL_CONTENT_FILTERED')
          if (reason != null && reason !== 'stop' && reason !== 'length') throw new DomainError('INVALID_COMPLETION')
          state.finish = reason ?? null
          if (index === 0) primary = choice
          else {
            state.text += content
            if (content) progress?.()
          }
        }
        if (!primary && !event.usage) continue
        event.choices = primary ? [primary] : []
        yield Buffer.from(`data: ${JSON.stringify(event)}\n\n`)
      }
      if (states.some((state) => !state.finish)) throw new DomainError('MODEL_STREAM_INTERRUPTED')
      alternatives.push(...states.slice(1).map(({ text, finish }) => alternative(text, finish)))
      yield Buffer.from('data: [DONE]\n\n')
    } catch (cause) {
      const error =
        cause instanceof DomainError
          ? cause
          : new DomainError(cause instanceof SyntaxError ? 'INVALID_COMPLETION' : 'MODEL_STREAM_INTERRUPTED')
      invalid?.(error, response.status)
      throw error
    }
  }
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  headers.set('content-type', 'text/event-stream')
  const frames = route()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const frame = await frames.next()
      if (frame.done) controller.close()
      else controller.enqueue(frame.value)
    },
    async cancel() {
      await frames.return(undefined)
    },
  })
  return new Response(body, { status: response.status, headers })
}
