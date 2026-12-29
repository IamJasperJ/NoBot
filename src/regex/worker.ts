import { parentPort } from 'node:worker_threads'
import { execute, type ProjectionRequest } from './execute.ts'

// A short VM deadline catches runaway matches without blocking other services.
// The outer queue owns the worker lifetime, including startup and termination.
parentPort!.on('message', (request: ProjectionRequest) => parentPort!.postMessage(execute(request)))
