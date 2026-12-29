import { parentPort, workerData } from 'node:worker_threads'
import { encoderFor, type TokenRequest, tokenize } from './tokenize.ts'

encoderFor(workerData)
parentPort!.on('message', (request: TokenRequest) => parentPort!.postMessage(tokenize(request)))
