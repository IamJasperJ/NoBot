import type { GenerationDiagnostic, Operation } from '../../shared/generation.ts'
import { errors } from '../i18n/en.ts'
import { DomainError } from '../i18n/index.ts'

type Failure =
  | { event: 'hook.failed'; hook: string }
  | { event: 'plugin.failed'; pluginId: string; stage: 'activate' | 'discover' | 'action' }
  | {
      event:
        | 'server.start_failed'
        | 'server.shutdown_failed'
        | 'server.workspace_close_failed'
        | 'server.error'
        | 'prompt.warmup_failed'
        | 'oauth.login_failed'
    }
  | { event: 'http.request_failed'; method: string; route: string; status: number }
  | ({ event: 'generation.failed'; runId: string; operation: Operation['type'] } & Partial<
      Omit<GenerationDiagnostic, 'code'>
    >)

const messages = {
  'hook.failed': 'A NoBot hook failed.',
  'plugin.failed': 'A NoBot plugin failed.',
  'server.start_failed': 'NoBot failed to start.',
  'server.shutdown_failed': 'NoBot failed to shut down cleanly.',
  'server.workspace_close_failed': 'An account workspace failed to close cleanly.',
  'prompt.warmup_failed': 'Could not precompute local prompt data.',
  'server.error': 'The HTTP server encountered an error.',
  'http.request_failed': 'The server could not process the request.',
  'generation.failed': 'Generation failed.',
  'oauth.login_failed': 'OAuth sign-in failed.',
} satisfies Record<Failure['event'], string>

const systemCodes = new Set([
  'EADDRINUSE',
  'EADDRNOTAVAIL',
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOTFOUND',
  'ENOSPC',
  'EEXIST',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ERR_INVALID_URL',
  'ERR_SQLITE_ERROR',
  'ERR_SQLITE_BUSY',
])

// Log only known codes. Provider responses, exception messages, and stacks can contain private data.
function diagnostic(error: unknown) {
  if (error instanceof DomainError) {
    const template = errors[error.code][1]
    return { code: error.code, reason: template.includes('{') ? undefined : template }
  }
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    if (systemCodes.has(error.code)) return { code: error.code }
  }
  if (error instanceof TypeError) return { code: 'TYPE_ERROR' }
  if (error instanceof SyntaxError) return { code: 'SYNTAX_ERROR' }
  if (error instanceof RangeError) return { code: 'RANGE_ERROR' }
  return { code: 'UNKNOWN_ERROR' }
}

type LogEntry = (Failure & ReturnType<typeof diagnostic>) | { event: 'server.listening'; origin: string }

function write(entry: LogEntry) {
  const info = entry.event === 'server.listening'
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level: info ? 'info' : 'error',
    message: entry.event === 'server.listening' ? 'NoBot is listening.' : messages[entry.event],
    ...entry,
  })
  if (info) console.info(line)
  else console.error(line)
}

export function logFailure(context: Failure, error: unknown) {
  const issue = diagnostic(error)
  write({ ...context, ...issue })
  return issue.code
}

export function logListening(url: string) {
  write({ event: 'server.listening', origin: new URL(url).origin })
}
