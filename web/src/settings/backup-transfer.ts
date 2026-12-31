import {
  type TavernEvent,
  type TavernKind,
  type TavernProgress,
  type TavernReport,
  type UploadStatus,
  uploadChunkBytes,
} from '../../../shared/tavern-import.ts'
import { ApiError, request, sendRequest } from '../api.ts'

const root = '/imports/tavern'
export type TransferProgress = { bytes: number } | TavernProgress

// Each frame contains exactly one JSON data line. A final report is required:
// an interrupted stream never counts as a successful import.
async function follow(path: string, body: unknown, update: (status: TransferProgress) => void, signal?: AbortSignal) {
  const response = await sendRequest(`${path}?stream=1`, 'POST', body, signal)
  if (!response.body) throw new ApiError(502, '')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let partial = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) throw new ApiError(502, '')
      const lines = (partial + value).split('\n')
      partial = lines.pop()!
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const data = JSON.parse(line.slice(5)) as TavernEvent | null
        if (!data) continue
        if ('error' in data) throw new ApiError(data.status, data.error)
        if ('report' in data) return data.report
        update(data.progress)
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export async function scanBackup(
  file: File,
  copyConflicts: boolean,
  signal: AbortSignal,
  update: (status: TransferProgress) => void,
  release: (ticket: string) => void,
) {
  if (file.size <= uploadChunkBytes)
    return request<TavernReport>(`${root}/preview${copyConflicts ? '?conflicts=copy' : ''}`, 'POST', file, signal)
  const { ticket } = await request<UploadStatus>(`${root}/uploads`, 'POST', { size: file.size, copyConflicts }, signal)
  const path = `${root}/uploads/${ticket}`
  try {
    for (let offset = 0; offset < file.size; ) {
      const chunk = file.slice(offset, offset + uploadChunkBytes)
      const next = await request<UploadStatus>(`${path}?offset=${offset}`, 'PUT', chunk, signal)
      if (next.offset !== offset + chunk.size || next.ticket !== ticket) throw new ApiError(409, '')
      offset = next.offset
      update(offset < file.size ? { bytes: offset } : { processed: 0 })
    }
    return await follow(`${path}/preview`, undefined, update, signal)
  } catch (error) {
    release(ticket)
    throw error
  }
}

export function releaseBackup(ticket: string) {
  return sendRequest(`${root}/${ticket}`, 'DELETE')
}
export function commitBackup(
  ticket: string,
  kinds: TavernKind[],
  large: boolean,
  update: (status: TransferProgress) => void,
) {
  const path = `${root}/commit`
  return large ? follow(path, { ticket, kinds }, update) : request<TavernReport>(path, 'POST', { ticket, kinds })
}
