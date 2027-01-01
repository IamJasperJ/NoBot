import type { PluginTiming } from '../../shared/activity.ts'

// No arguments, returned text, credentials or exception messages are retained. Stages are fixed by the host.
export class PluginMetrics {
  private readonly stages = new Map<string, PluginTiming>()
  observe(stage: string, work: () => unknown) {
    const started = performance.now()
    const row = this.stages.get(stage) ?? { stage, count: 0, failures: 0, lastMs: 0, maxMs: 0, maxSyncMs: 0 }
    this.stages.set(stage, row)
    const finish = (failed: boolean) => {
      row.count++
      row.lastMs = performance.now() - started
      row.maxMs = Math.max(row.maxMs, row.lastMs)
      if (failed) {
        row.failures++
        row.lastFailure = Date.now()
      }
    }
    try {
      const result = work()
      if (result instanceof Promise) {
        return result.then(
          (value) => {
            finish(false)
            return value
          },
          (error) => {
            finish(true)
            throw error
          },
        )
      }
      finish(false)
      return result
    } catch (error) {
      finish(true)
      throw error
    } finally {
      row.maxSyncMs = Math.max(row.maxSyncMs, performance.now() - started)
    }
  }
  snapshot() {
    return Array.from(this.stages.values(), (row) => ({ ...row }))
  }
}
