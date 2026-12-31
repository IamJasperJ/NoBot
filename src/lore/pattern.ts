import { type Context, createContext, Script } from 'node:vm'

export type PatternQuery = { pattern: RegExp; input: string }
const test = new Script('pattern.test(input)')
let context: Context | undefined

// A hard stop protects against pathological backtracking. An interrupted test has no truth value.
export function evaluatePattern({ pattern, input }: PatternQuery): boolean | null {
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
