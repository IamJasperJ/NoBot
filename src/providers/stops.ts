import type { SimpleStreamOptions } from '@earendil-works/pi-ai'
import { maxStopSequences } from '../../shared/stops.ts'
import { record } from './compatibility.ts'
import type { ResolvedModel } from './models.ts'

// Choose the transport from the protocol used by Pi. A gateway model alias never changes the payload dialect.
function rule(api: string) {
  switch (api) {
    case 'openai-completions':
      return { field: 'stop', limit: 4 } as const
    case 'google-generative-ai':
    case 'google-vertex':
      return { field: 'stopSequences', limit: 5, length: 16 } as const
    case 'anthropic-messages':
      return { field: 'stop_sequences', limit: maxStopSequences } as const
    case 'mistral-conversations':
      return { field: 'stop', limit: maxStopSequences } as const
    default:
      return { field: undefined, limit: 0 } as const
  }
}

export function supportsStops(model: ResolvedModel) {
  return (
    !!rule(model.api).limit &&
    !model.compatibility?.omit?.includes('stop') &&
    !model.requestFields?.omit?.includes('stop')
  )
}

export function selectStops(api: string, values: readonly string[]) {
  const { limit, length } = rule(api)
  const first = values.slice(0, limit)
  // The reference selects the first five before filtering by length. Never truncate a marker.
  return length ? first.filter((v) => v.length > 0 && v.length <= length) : first
}

// One state per speaker. Template expansion, script edits and synthetic probes
// all replace the logical set. Only the model-facing projection is limited.
export function stopPlan(model: ResolvedModel, options: Pick<SimpleStreamOptions, 'samplingParams'>) {
  const enabled = supportsStops(model)
  const { field } = rule(model.api)
  let local: readonly string[] = []
  let sent: string[] = []
  function replace(values: readonly string[]) {
    local = values
    sent = enabled ? selectStops(model.api, local) : []
    if (model.api === 'openai-completions') {
      if (sent.length) {
        options.samplingParams ??= {}
        options.samplingParams.stop = sent
      } else if (options.samplingParams) delete options.samplingParams.stop
    }
  }
  // Anthropic and Google do not read samplingParams. Merge only their dedicated
  // field at Pi's payload boundary, retaining the SDK's tools, signals and config.
  function native(payload: Record<string, unknown>) {
    if (!field || !sent.length) return payload
    if (field === 'stopSequences') return { ...payload, config: { ...record(payload.config), stopSequences: sent } }
    return { ...payload, [field]: sent }
  }
  return {
    replace,
    native,
    get local() {
      return local
    },
    get usage() {
      if (!local.length) return undefined
      // Endpoint-owned overrides do not count as forwarded user markers.
      const count = Object.hasOwn(model.requestFields?.body ?? {}, 'stop') ? 0 : sent.length
      return { local: local.length, sent: count }
    },
  }
}
