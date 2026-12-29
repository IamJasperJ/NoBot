import { expandTemplate, type MacroOptions, type Variables } from '../macros/engine.ts'
import { isSharedRead, readScope } from '../variables/macros.ts'
import { type SpeakerVariables, VariableTurn } from '../variables/runtime.ts'
import type { MacroRenderer } from './apply.ts'

// A regex worker gets only public, serializable inputs. No database handles,
// private variables, tool grants or callbacks cross the thread boundary.
export type Bindings = {
  names: Map<string | null, Variables>
  speakers: string[]
  variables: ReturnType<SpeakerVariables['publicState']>
  now: number
  locale: 'zh' | 'en'
  seed: string
  randomSeed: string
  state: {
    isMobile?: boolean
    lastGenerationType?: string
    firstIncludedMessageId?: number
    firstDisplayedMessageId?: number
    visibleCount?: number
    currentSwipeId?: number
    lastSwipeId?: number
  }
}

export function macroRenderer(environment: (id?: string | null) => Variables, options: MacroOptions): MacroRenderer {
  return (text, id, escaped, unsupported, literal) => {
    const vars = environment(id)
    return expandTemplate(text, literal ? { ...vars, match: () => literal('$0') } : vars, unsupported, undefined, {
      ...options,
      transformValue: escaped ? RegExp.escape : undefined,
      literal,
    })
  }
}

export function restoreRenderer({ names, speakers, state, variables, ...options }: Bindings) {
  const { entries, documents } = variables
  const scoped = documents && readScope(documents.inheritWorld, (scope) => documents.scopes.get(scope)!)
  const publicVariables = new VariableTurn({ entries, macros: false, tools: false }, scoped).speaker(null)
  const render = macroRenderer((id) => names.get(id ?? null)!, {
    ...options,
    state: {
      ...state,
      currentSwipeId: () => state.currentSwipeId,
      lastSwipeId: () => state.lastSwipeId,
      visibleCount: () => state.visibleCount ?? 0,
    },
    variables: {
      resolve: (name, args) => (isSharedRead(name) ? publicVariables.resolve(name, args, undefined, false) : undefined),
    },
  })
  render.speakers = () => speakers
  return render
}
