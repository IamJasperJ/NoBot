import type { AssistantMessageEvent } from '@earendil-works/pi-ai'
import { type GenerationTimeouts, generationTimeouts } from '../../shared/endpoints.ts'
import type { GenerationDiagnostic } from '../../shared/generation.ts'

type Timeout = NonNullable<GenerationDiagnostic['timeout']>
type Phase = Timeout['phase']

// Each request, including a tool continuation, gets a fresh first-output or complete-response window.
// Local hooks and tools retain their own guard, independent of the connection's network settings.
export class GenerationDeadline {
  private readonly limits: Record<Phase, number>
  private readonly expire: (timeout: Timeout) => void
  private readonly firstOutput?: () => void
  private phase: Phase | undefined = 'local'
  private until = 0
  private timer?: NodeJS.Timeout

  constructor(overrides: GenerationTimeouts | undefined, expire: (timeout: Timeout) => void, firstOutput?: () => void) {
    this.limits = { local: 60, ...generationTimeouts, ...overrides }
    this.expire = expire
    this.firstOutput = firstOutput
    this.local()
  }

  request(stream: boolean) {
    this.arm(stream ? 'first' : 'buffered')
  }

  local() {
    this.arm('local')
  }

  // HTTP headers, SSE keepalives and empty deltas do not prove that the model is generating.
  observe(part: AssistantMessageEvent) {
    if (
      ('delta' in part && part.delta.length > 0) ||
      ('content' in part && part.content.length > 0) ||
      part.type === 'toolcall_end'
    )
      this.progress()
  }

  progress = () => {
    if (this.phase === 'first') this.firstOutput?.()
    if (this.phase === 'first' || this.phase === 'idle') this.arm('idle')
  }

  close() {
    clearTimeout(this.timer)
    this.phase = undefined
  }

  private arm(phase: Phase) {
    if (!this.phase) return
    const ms = this.limits[phase] * 1000
    this.until = performance.now() + ms
    // Reuse the timer across deltas. A shorter phase must be able to fire before the old deadline.
    if (this.timer && this.phase === phase) return
    this.phase = phase
    clearTimeout(this.timer)
    this.timer = setTimeout(this.check, ms)
  }

  private check = () => {
    const phase = this.phase
    if (!phase) return
    const remaining = this.until - performance.now()
    if (remaining > 0) this.timer = setTimeout(this.check, Math.ceil(remaining))
    else {
      this.close()
      this.expire({ phase, seconds: this.limits[phase] })
    }
  }
}
