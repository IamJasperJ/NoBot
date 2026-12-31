import type { ErrorCode } from '../i18n/en.ts'
import { DomainError } from '../i18n/index.ts'
import { type ProjectionSource, type Rule, ruleProjector } from './apply.ts'
import { type Bindings, restoreRenderer } from './bindings.ts'

export type Line = { role: ProjectionSource; text: string; depth?: number; speakerId?: string | null; edited?: boolean }
export type ProjectionRequest = { rules: Rule[]; lines: Line[]; bindings?: Bindings; display: boolean }
export type Projected = {
  text: string
  growth: number
  error?: { code: ErrorCode; name?: string; origin: 'chat' | 'card' | 'preset' | 'global' }
}

// Retain completed rows on interruption. A failing history rule aborts the request.
// A display failure affects only its row; repeated timeouts stop the bounded batch.
export function execute({ rules, lines, bindings, display }: ProjectionRequest) {
  const output: Projected[] = []
  let projector: ReturnType<typeof ruleProjector> | undefined
  let timeouts = 0
  while (output.length < lines.length) {
    const start = output.length
    try {
      projector ??= ruleProjector(rules, bindings && restoreRenderer(bindings))
      const program = projector
      const pages = program.rows(lines.length - start, (apply, i) => {
        const row = lines[start + i]!
        const before = program.remaining
        const text = apply(row.role, row.text, row.depth, row.speakerId, row.edited)
        output.push({ text, growth: before - program.remaining })
      })
      for (const _ of pages) {
        /* Each slice has a fresh VM deadline. */
      }
    } catch (cause) {
      if (!(cause instanceof DomainError)) throw cause
      const rule = projector?.current
      const origin = rule && 'origin' in rule && rule.origin ? rule.origin : 'chat'
      const error = { code: cause.code, origin, name: rule?.name } as const
      const stop =
        !display || !projector || projector.remaining < 0 || (cause.code === 'REGEX_TIMEOUT' && ++timeouts >= 2)
      do {
        const row = lines[output.length]
        if (!row) throw cause
        output.push({ text: row.text, growth: 0, error })
      } while (stop && output.length < lines.length)
    }
  }
  return output
}
