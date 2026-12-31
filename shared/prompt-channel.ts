import { z } from 'zod'
import { stopSequences } from './stops.ts'
import { isJsonValue, type JsonValue } from './variables.ts'

// 消息身份留在服务端。窗口外只传位置，不传存档 ID、原文、附件或工具内容。
export type PromptRow = {
  role: 'user' | 'assistant' | 'system'
  content?: string
  name?: string
  position?: number
  readonly?: boolean
}
export type BookActivation =
  { position: string } | { bookId: string; bookName: string; entryId: string; uid: number; position: string }
export type MacroEnvironment = {
  names: Record<'user' | 'char' | 'group' | 'groupnotmuted' | 'charifnotgroup' | 'notchar', string>
  actor?: number
  now: number
  offset: number
  locale?: 'zh' | 'en'
  trigger: string
  isMobile?: boolean
  firstDisplayed?: number
  firstIncluded?: number
  model: string
}
export type PromptStage =
  | {
      stage: 'context'
      speaker: number
      environment?: MacroEnvironment
      text?: string
      restored?: DialogueView
      activated: BookActivation[]
      scan?: { budget: number; overflowed: boolean; state?: number; passes?: number; start?: number }
    }
  | { stage: 'prompt'; speaker: number; final?: boolean; messages: PromptRow[]; params: Record<string, unknown> }

const text = z.string().max(80000)
const metadata = z.custom<Record<string, JsonValue>>(
  (v) => !!v && typeof v === 'object' && !Array.isArray(v) && isJsonValue(v) && JSON.stringify(v).length <= 65536,
)
const dialogueView = z.strictObject({ user: text.min(1), assistant: text.min(1), extra: metadata.optional() })
export type DialogueView = z.infer<typeof dialogueView>
const edit = z.strictObject({ index: z.number().int().nonnegative(), text: text.nullable() })
const controls = z
  .strictObject({
    temperature: z.number().min(0).max(2),
    top_p: z.number().min(0).max(1),
    frequency_penalty: z.number().min(-2).max(2),
    presence_penalty: z.number().min(-2).max(2),
    seed: z.number().int().min(0).max(2147483647),
    stop: stopSequences,
  })
  .partial()

export const promptAnswer = z.discriminatedUnion('stage', [
  z.strictObject({ stage: z.literal('context'), user: text.optional(), assistant: text.optional() }),
  z.strictObject({
    stage: z.literal('prompt'),
    edits: z
      .array(edit)
      .max(51000)
      .refine(
        (items) =>
          items.every((m, i) => !i || items[i - 1]!.index < m.index) &&
          items.reduce((n, m) => n + (m.text?.length ?? 0), 0) <= 512000,
      ),
    controls: controls.optional(),
    dialogue: dialogueView.optional(),
  }),
])
export type PromptAnswer = z.infer<typeof promptAnswer>
export type PromptFilter = (stage: PromptStage, signal: AbortSignal) => Promise<PromptAnswer>
