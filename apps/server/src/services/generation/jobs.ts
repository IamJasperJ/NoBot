import type { GenerateEvent, MessageDTO } from '@nobot/shared'

export interface GenerationHooks {
  beforeMessage?: () => void
  /** 在消息提交事务内写房间事件与账本，返回提交后才执行的广播。 */
  saved?: (message: MessageDTO) => () => void
}
export interface Job {
  hooks?: GenerationHooks
  chatId: string
  controller: AbortController
  deleted: boolean
  /** 正在生成的那条消息；两条消息之间为 null */
  current: { startEvent: GenerateEvent; base: string; content: string; reasoning: string } | null
  /** 任务结束后才有：结束时推送过的事件，结束后订阅的人会收到 */
  finished: GenerateEvent[] | null
  listeners: Set<(e: GenerateEvent) => void>
}

const jobs = new Map<string, Job>()

export function isGenerating(chatId: string) {
  return jobs.has(chatId)
}

export function getJob(chatId: string) {
  return jobs.get(chatId)
}

export function registerJob(job: Job) {
  jobs.set(job.chatId, job)
}

export function releaseJob(job: Job) {
  if (jobs.get(job.chatId) === job) jobs.delete(job.chatId)
}

export function abortGeneration(chatId: string) {
  jobs.get(chatId)?.controller.abort()
}

/** 删除会话时放弃未保存的结果；普通停止仍保留输入和已生成的内容。 */
export function abortGenerationForChatDeletion(chatId: string) {
  const job = jobs.get(chatId)
  if (!job) return
  job.deleted = true
  job.controller.abort()
}
