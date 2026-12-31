import { type Context, createContext, Script } from 'node:vm'

export type PatternQuery = { patterns: RegExp[]; input: string }
export type Match = boolean | null
const test = new Script('pattern.test(input)')
let context: Context | undefined

// A hard stop protects against pathological backtracking. An interrupted test has no truth value.
function evaluatePattern(pattern: RegExp, input: string): Match {
  context ??= createContext({}, { codeGeneration: { strings: false, wasm: false } })
  context.pattern = pattern
  context.input = input
  pattern.lastIndex = 0
  try {
    return test.runInContext(context, { timeout: 750 }) as boolean
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT')
      return null
    throw error
  } finally {
    delete context.pattern
    delete context.input
  }
}

// Yield the worker to other scans between expressions. This slice controls scheduling
// only. A result always belongs to a completed test, and the caller resubmits the rest.
export function evaluateBatch({ patterns, input }: PatternQuery) {
  const results: Match[] = []
  const until = performance.now() + 32
  for (const pattern of patterns) {
    results.push(evaluatePattern(pattern, input))
    if (performance.now() >= until) break
  }
  return results
}
