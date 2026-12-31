import { parentPort } from 'node:worker_threads'
import { evaluatePattern, type PatternQuery } from './pattern.ts'

parentPort!.on('message', (query: PatternQuery) => parentPort!.postMessage(evaluatePattern(query)))
