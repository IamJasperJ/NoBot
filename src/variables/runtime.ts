import { z } from 'zod'
import type { HookTool } from '../hooks/tools.ts'
import { DomainError } from '../i18n/index.ts'
import { addValue, isSharedRead, readKey, scopeMacros, setKey } from './macros.ts'
import {
  type Variable,
  type VariableChange,
  type VariableView,
  variableChange,
  variableName,
  variableValue,
} from './schema.ts'

const toolInput = z.strictObject({ scope: z.enum(['chat', 'private']), name: variableName, value: variableValue })
const key = (owner: string | null, name: string) => `${owner ?? ''}/${name}`
const maxVariables = 256
const maxCharacters = 64000

const mutations = new Set([
  'setvar',
  'setprivate',
  'addvar',
  'incvar',
  'decvar',
  'deletevar',
  'flushvar',
  'setvarkey',
  'setvarindex',
])

export class VariableTurn {
  private readonly state: VariableView
  private readonly entries: Map<string, Variable>
  private characters: number
  private readonly scoped?: (name: string, args: readonly string[]) => string | undefined
  constructor(state: VariableView, scoped?: (name: string, args: readonly string[]) => string | undefined) {
    this.scoped = scoped
    this.state = state
    this.characters = state.entries.reduce((n, entry) => n + entry.value.length, 0)
    this.entries = new Map(state.entries.map((v) => [key(v.characterId, v.name), v]))
  }

  apply(change: VariableChange) {
    const { characterId, name, value } = change
    const id = key(characterId, name)
    const previous = this.entries.get(id)
    const size = this.characters - (previous?.value.length ?? 0) + (value?.length ?? 0)
    if (size > maxCharacters || (!previous && value !== null && this.entries.size >= maxVariables))
      throw new DomainError('VARIABLE_LIMIT')
    if (value === null) this.entries.delete(id)
    else this.entries.set(id, { characterId, name, value })
    this.characters = size
  }

  // Later speakers can read prior turns. Each speaker has access only to their own private variables.
  speaker(characterId: string | null, temporary = false) {
    const writes: VariableChange[] = []
    const change = (privateScope: boolean, name: string, value: string | null) => {
      if (privateScope && !characterId) throw new DomainError('INVALID_VARIABLE')
      const parsed = variableChange.safeParse({ characterId: privateScope ? characterId : null, name, value })
      if (!parsed.success) throw new DomainError('INVALID_VARIABLE')
      return parsed.data
    }
    const save = (entry: VariableChange) => {
      this.apply(entry)
      writes.push(entry)
    }
    const tool: HookTool | undefined = this.state.tools
      ? {
          name: 'set_variable',
          description:
            'Set a string variable for this chat or privately for the current speaker. Use short names with letters, digits, dots, hyphens or underscores. Changes are committed only when the entire turn succeeds.',
          parameters: {
            type: 'object',
            properties: {
              scope: { type: 'string', enum: characterId ? ['chat', 'private'] : ['chat'] },
              name: { type: 'string', minLength: 1, maxLength: 64 },
              value: { type: 'string', maxLength: 4000 },
            },
            required: ['scope', 'name', 'value'],
            additionalProperties: false,
          },
          execute({ args }) {
            const { scope, name, value } = toolInput.parse(args)
            save(change(scope === 'private', name, value))
            return 'Variable update staged.'
          },
        }
      : undefined
    // Lore scans may repeat. Stage writes only from approved preset blocks, once across all tool rounds.
    const pending = new Map<string, Map<string, VariableChange>>()
    const confirmed = new Map<string, VariableChange>()
    let temporarySize = 0
    return {
      tool,
      writes,
      resolve: (name: string, args: readonly string[], block: string | undefined, writable: boolean) => {
        if (scopeMacros.has(name)) return this.scoped?.(name, args)
        const write = mutations.has(name)
        const privateScope = name === 'getprivate' || name === 'setprivate' || name === 'getprivatepath'
        const canAssign = this.state.macros || (temporary && !privateScope)
        if (write ? !writable || !block || !canAssign : !isSharedRead(name) && !privateScope) return
        const parsed = variableName.safeParse(args[0])
        const indexed = name === 'getvarkey' || name === 'getvarindex' || name === 'setvarkey' || name === 'setvarindex'
        const path = name === 'getpath' || name === 'getprivatepath'
        const arity = path
          ? Math.max(2, args.length)
          : indexed
            ? write
              ? 3
              : 2
            : ['setvar', 'setprivate', 'addvar'].includes(name)
              ? 2
              : 1
        if (!parsed.success || args.length !== arity) {
          if (write) throw new DomainError('INVALID_VARIABLE')
          return
        }
        if (privateScope && !write && !characterId) return ''
        const id = key(privateScope ? characterId : null, parsed.data)
        // A staged deletion hides the old value in this block. Messages and cards read only committed branch values.
        const staged = block ? (pending.get(block)?.get(id) ?? confirmed.get(id)) : undefined
        const previous = (staged ?? this.entries.get(id))?.value ?? undefined
        if (!write) {
          if (indexed || path) return readKey(previous, args[1]!, args.slice(2))
          if (name === 'hasvar' || name === 'varexists') return String(previous !== undefined)
          return previous ?? ''
        }
        let value: string | null
        switch (name) {
          case 'deletevar':
          case 'flushvar':
            value = null
            break
          case 'incvar':
            value = addValue(previous, '1')
            break
          case 'decvar':
            value = addValue(previous, '-1')
            break
          case 'addvar':
            value = addValue(previous, args[1]!)
            break
          case 'setvarkey':
          case 'setvarindex':
            value = setKey(previous, args[1]!, args[2]!)
            break
          default:
            value = args[1]!
        }
        const entry = change(privateScope, parsed.data, value)
        // Temporary assignments live only in the speaker's ordered template evaluation. No value
        // enters the tool state, the next speaker's view or the persistent write queue.
        const bucket = temporary ? confirmed : (pending.get(block!) ?? new Map<string, VariableChange>())
        if (temporary) {
          temporarySize += (entry.value?.length ?? 0) - (bucket.get(id)?.value?.length ?? 0)
          if (temporarySize > maxCharacters) throw new DomainError('VARIABLE_LIMIT')
        }
        bucket.set(id, entry)
        if (bucket.size > maxVariables) throw new DomainError('VARIABLE_LIMIT')
        if (!temporary) pending.set(block!, bucket)
        return name === 'incvar' || name === 'decvar' ? value! : ''
      },
      // Only required blocks and assignments without output may affect later templates before budget allocation.
      finishBlock(block: string) {
        const writes = pending.get(block)
        if (writes) for (const [id, entry] of writes) confirmed.set(id, entry)
      },
      accept(placements: readonly { id: string }[], excluded: readonly { id: string }[]) {
        for (const [block, entries] of pending) {
          // Assignment-only blocks emit no text. Skip writes from blocks dropped by the budget or by hooks.
          if (!placements.some((p) => p.id === block) && excluded.some((p) => p.id === block)) continue
          for (const entry of entries.values()) save(entry)
        }
        pending.clear()
        confirmed.clear()
      },
    }
  }
}

export type SpeakerVariables = ReturnType<VariableTurn['speaker']>
