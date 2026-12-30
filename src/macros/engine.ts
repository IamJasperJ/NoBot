import { DomainError } from '../i18n/index.ts'
import * as evaluator from './evaluator.ts'

export { hasMacros, type MacroOptions, type MacroState, type ReadOnlyOutlets, type Variables } from './evaluator.ts'

// Translate shared evaluator errors without bundling server translations in the browser.
function checked<Args extends unknown[], Value>(evaluate: (...args: Args) => Value) {
  return (...args: Args) => {
    try {
      return evaluate(...args)
    } catch (error) {
      if (error instanceof evaluator.MacroError) throw new DomainError(error.code)
      throw error
    }
  }
}

export const expandTemplate = checked(evaluator.expandTemplate)
export const publicTemplate = checked(evaluator.publicTemplate)
export const splitTemplate = checked(evaluator.splitTemplate)
