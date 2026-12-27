import { parentPort, workerData } from 'node:worker_threads'
import { DomainError } from '../i18n/index.ts'
import { decodeCard } from './card-reader.ts'

const { bytes, index } = workerData as { bytes: Uint8Array; index?: number }
try {
  parentPort!.postMessage(decodeCard(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), index))
} catch (error) {
  parentPort!.postMessage({ code: error instanceof DomainError ? error.code : 'INVALID_CHARACTER_CARD' })
}
