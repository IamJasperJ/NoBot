import { parentPort } from 'node:worker_threads'
import { evaluateBatch, type PatternQuery } from './pattern.ts'

parentPort!.on('message', (query: PatternQuery) => parentPort!.postMessage(evaluateBatch(query)))
