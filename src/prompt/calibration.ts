import { summarizeUsage } from '../../shared/usage.ts'
import type { ChatCursor } from '../chats/store.ts'
import type { ResolvedModel } from '../providers/models.ts'
import type { PromptReport } from './compile.ts'
import type { Round } from './context.ts'
import type { GenerationPlan } from './generation.ts'
import type { TokenMeter } from './token-counter.ts'

export type Calibration = { factor: number; samples: number }

// Keep ratios only, per workspace. A different chat, preset revision, encoding or route starts cold.
export class TokenCalibration {
  private readonly samples = new Map<string, number[]>()

  select(
    route: string,
    model: ResolvedModel,
    chat: ChatCursor,
    preset: Round['selected'],
    plan: GenerationPlan,
    encoding: string,
    speaker: string | null,
  ) {
    if (!model.calibrationRevision) return
    return this.forRequest(
      JSON.stringify([
        route,
        model.calibrationRevision,
        model.compatibility?.protocol,
        encoding,
        plan.stream,
        plan.budget.window,
        chat.worldId,
        chat.id,
        preset.id,
        preset.revision,
        speaker,
      ]),
    )
  }

  forRequest(key: string) {
    const prior = this.samples.get(key) ?? []
    const upper = Math.max(...prior)
    // Require a narrow range and reserve 10% above the highest observed cost.
    // Never discount local counts by more than 15%, even for a heavily cached route.
    const stable = prior.length >= 6 && upper - Math.min(...prior) <= 0.08
    const factor = Math.max(0.85, Math.ceil(upper * 110) / 100)
    const adjustment = stable && factor < 1 ? { factor, samples: prior.length } : undefined
    return {
      adjustment,
      observe: (report: PromptReport) => {
        const actual = report.usage && summarizeUsage(report.usage).totalInput
        const raw = report.calibration?.rawTokens ?? report.tokens
        if (!actual || raw < 4096 || report.tokenSource !== 'local') return
        const ratio = actual / raw
        const values = this.samples.get(key) ?? []
        if (ratio < 0.5 || ratio > 1.5 || (adjustment && actual > report.tokens)) {
          this.samples.delete(key)
          return
        }
        values.push(ratio)
        if (values.length > 12) values.shift()
        this.samples.delete(key)
        if (this.samples.size >= 128) this.samples.delete(this.samples.keys().next().value!)
        this.samples.set(key, values)
      },
      reset: () => this.samples.delete(key),
    }
  }
}

// Calibration is a candidate until the last projected message has been measured.
// Segmentation is sticky for a speaker, so an expanded budget can only shrink.
export function localAllowance(available: number, meter?: TokenMeter, calibration?: Calibration) {
  return calibration && meter?.encoding && meter.source === 'local'
    ? Math.floor(available / calibration.factor)
    : available
}
