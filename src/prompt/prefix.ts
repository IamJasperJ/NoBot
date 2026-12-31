import { createHmac, type KeyObject } from 'node:crypto'
import type { PlayerMessage } from '../chats/images.ts'
import { type OutgoingMessage, toolHeader } from '../providers/prompt.ts'
import type { PromptReport } from './compile.ts'

// These account-keyed tags never enter public reports, including the temporary job endpoint.
// The first tag identifies the format and key so restored receipts cannot produce a spurious mismatch.
const width = 16
const tags = new WeakMap<PromptReport, string>()

export function capturePrefix(report: PromptReport, messages: OutgoingMessage[], key: KeyObject) {
  const tag = (value: string) => createHmac('sha256', key).update(value).digest('base64url').slice(0, width)
  const parts = [tag('nobot:prompt:v1')]
  for (let i = Number(toolHeader(messages[0])); i < messages.length; i++) {
    const row = messages[i]!
    const user = row.role === 'user' ? (row as PlayerMessage) : undefined
    // Profile the projected message, excluding timestamps, costs and other local metadata.
    // Image IDs refer to immutable content, so no image bytes need to be loaded here.
    parts.push(
      tag(
        JSON.stringify([
          row.role,
          row.name,
          row.prefix,
          user?.ordered ?? row.content,
          user?.images,
          row.role === 'toolResult' ? row.toolCallId : undefined,
          row.role === 'system' ? row.sections : undefined,
        ]),
      ),
    )
  }
  tags.set(report, parts.join(''))
}

export function encodeReport(report: PromptReport) {
  return JSON.stringify({ ...report, _prefix: tags.get(report) })
}

function compare(before: string, after: string) {
  if (!before || before.length % width || after.length % width || before.slice(0, width) !== after.slice(0, width))
    return
  const end = Math.min(before.length, after.length)
  let offset = width
  while (offset < end && before.slice(offset, offset + width) === after.slice(offset, offset + width)) offset += width
  return { shared: offset / width - 1, before: before.length / width - 1, after: after.length / width - 1 }
}

export function decodeReport(data: string, current?: unknown): PromptReport {
  const { _prefix, ...report } = JSON.parse(data) as PromptReport & { _prefix?: string }
  if (typeof _prefix === 'string' && typeof current === 'string') report.prefixComparison = compare(_prefix, current)
  return report
}
