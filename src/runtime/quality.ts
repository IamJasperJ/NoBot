import { hash } from 'node:crypto'
import type { Progress } from '../../shared/generation.ts'
import { summarizeUsage, type UsageParts } from '../../shared/usage.ts'

type Sample = {
  elapsedMs: number
  failed: boolean
  empty: boolean
  clipped: boolean
  output: number
  reasoning: number
}

const modelKey = (model: string) => hash('sha256', model, 'base64')
const windowSize = 50
const modelLimit = 32

// One bounded history per account workspace. Keep no messages, reports or raw route identifiers.
export class GenerationQuality {
  private readonly history = new Map<string, Sample[]>()

  record(
    { model, phase, diagnostic }: Pick<Progress, 'model' | 'phase' | 'diagnostic'>,
    reports: readonly { usage?: UsageParts }[],
    elapsedMs: number,
    clipped: boolean,
  ) {
    if (!reports.length || (phase !== 'completed' && phase !== 'failed')) return
    const code = diagnostic?.code
    const empty = code === 'EMPTY_MODEL_REPLY' || code === 'REASONING_ONLY_REPLY' || code === 'MODEL_OUTPUT_LIMIT'
    // A task may contain several speakers and tool rounds. Weight by output tokens with a known breakdown.
    let output = 0
    let reasoning = 0
    for (const { usage } of reports) {
      if (!usage) continue
      const { outputTokens, reasoningTokens } = summarizeUsage(usage)
      if (outputTokens && reasoningTokens !== undefined) {
        output += outputTokens
        reasoning += reasoningTokens
      }
    }
    const key = modelKey(model)
    const recent = this.history.get(key) ?? []
    if (recent.length === windowSize) recent.shift()
    recent.push({ failed: phase === 'failed', elapsedMs, empty, clipped, output, reasoning })
    this.history.delete(key)
    this.history.set(key, recent)
    if (this.history.size > modelLimit) this.history.delete(this.history.keys().next().value!)
  }

  summary(model: string) {
    const recent = this.history.get(modelKey(model)) ?? []
    let elapsed = 0
    let failed = 0
    let empty = 0
    let clipped = 0
    let output = 0
    let reasoning = 0
    for (const item of recent) {
      elapsed += item.elapsedMs
      failed += Number(item.failed)
      empty += Number(item.empty)
      clipped += Number(item.clipped)
      output += item.output
      reasoning += item.reasoning
    }
    return {
      count: recent.length,
      windowSize,
      failed,
      empty,
      clipped,
      meanMs: recent.length ? Math.round(elapsed / recent.length) : undefined,
      reasoningRatio: output ? reasoning / output : undefined,
    }
  }
}

export type QualitySummary = ReturnType<GenerationQuality['summary']>
