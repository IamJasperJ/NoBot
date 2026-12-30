import type { AgentTool } from '@earendil-works/pi-agent-core'
import { type SystemMessage, type Tool, toToolDeclaration } from '@earendil-works/pi-ai'
import { isDraftType } from '../../shared/generation.ts'
import { DomainError } from '../i18n/index.ts'
import type { SpeakerContext } from './bus.ts'
import type { HookFlow } from './flow.ts'
import { bounded, invalid } from './stages.ts'

type Execution = SpeakerContext & { runId: string; callId: string; args: unknown }
export type HookTool = Pick<Tool, 'name' | 'description' | 'parameters'> & {
  execute(context: Readonly<Execution>, signal: AbortSignal): string | Promise<string>
}

export function defineTool({ name, description, parameters, execute }: HookTool) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/i.test(name)) throw new DomainError('INVALID_HOOK_NAME')
  if (
    typeof description !== 'string' ||
    !description.trim() ||
    description.length > 12000 ||
    !parameters ||
    typeof parameters !== 'object' ||
    !('type' in parameters) ||
    parameters.type !== 'object' ||
    typeof execute !== 'function'
  )
    invalid()
  // Snapshot only the declaration fields. Pi validates each call against this same JSON schema.
  const declaration = toToolDeclaration({ name, description, parameters })
  return () => ({ declaration, execute })
}

// The declaration and executable set must agree or Pi inserts a tool-change message into the transcript.
export function speakerTools(flow: HookFlow, context: SpeakerContext, system: SystemMessage, builtin?: HookTool) {
  if (isDraftType(context.operation)) return
  const providers = flow.matching('toolDefinition', context)
  if (!providers.length && !builtin) return
  const definitions = providers.map((p) => ({ ...p.callback(), timeout: p.scope.timeoutMs }))
  if (builtin) definitions.push({ ...defineTool(builtin)(), timeout: undefined })
  const toolsAdded = [...(system.toolsAdded ?? []), ...definitions.map((d) => d.declaration)]
  if (new Set(toolsAdded.map((d) => d.name)).size !== toolsAdded.length) throw new DomainError('INVALID_HOOK_NAME')
  return {
    system: { ...system, toolsAdded },
    bind(runId: string, signal: AbortSignal, fail: (err: unknown) => void): AgentTool[] {
      return definitions.map(({ declaration, execute, timeout }) => ({
        ...declaration,
        label: declaration.name,
        async execute(callId, args, piSignal) {
          try {
            const input = Object.freeze({ ...context, runId, callId, args: structuredClone(args) })
            const parent = piSignal ? AbortSignal.any([piSignal, signal]) : signal
            const text = await bounded('toolDefinition', parent, timeout, (s) => execute(input, s))
            if (typeof text !== 'string' || !text.trim() || text.length > 40000) invalid()
            return { content: [{ type: 'text', text }], details: null }
          } catch (error) {
            fail(error)
            throw new DomainError('HOOK_FAILED')
          }
        },
      }))
    },
  }
}
