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

// Each display row succeeds or fails atomically. A failed context projection
// stops at the exact rule so no incomplete prompt can reach the model.
export function execute({ rules, lines, bindings, display }: ProjectionRequest) {
  const program = ruleProjector(rules, bindings && restoreRenderer(bindings))
  const output: Projected[] = []
  for (const row of lines) {
    const before = program.remaining
    try {
      const text = program.transform(row.role, row.text, row.depth, row.speakerId, row.edited)
      output.push({ text, growth: before - program.remaining })
    } catch (cause) {
      if (!(cause instanceof DomainError)) throw cause
      const rule = program.current
      const origin = rule && 'origin' in rule && rule.origin ? rule.origin : 'chat'
      output.push({ text: row.text, growth: 0, error: { code: cause.code, origin, name: rule?.name } })
      if (!display) break
    }
  }
  return output
}
