export type Activity = {
  id: string
  kind: 'reply' | 'draft' | 'image' | 'action'
  worldId: number
  chatId: number
  plugin?: string
  started: number
  phase: 'running' | 'review' | 'failed'
}

export type WorkspaceChange = 'plugins' | 'tasks' | 'media'

export interface PluginTiming {
  stage: string
  count: number
  failures: number
  lastMs: number
  maxMs: number
  maxSyncMs: number
  lastFailure?: number
}
