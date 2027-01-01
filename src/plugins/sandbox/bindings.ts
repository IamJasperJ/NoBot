import { z } from 'zod'
import type { HookEvents } from '../../hooks/bus.ts'
import type { HookTool } from '../../hooks/tools.ts'
import { DomainError } from '../../i18n/index.ts'
import type { PluginContext } from '../instance.ts'

type Invoke = (index: number, input: unknown, signal?: AbortSignal, action?: boolean) => unknown
const subscription = z.strictObject({
  method: z.enum([
    'on',
    'use',
    'action',
    'resource',
    'imageInput',
    'imageTool',
    'imagePrompt',
    'addPrompt',
    'addAsyncPrompt',
    'registerMacro',
    'registerProgram',
    'registerCommand',
    'registerTool',
    'registerTokenCounter',
  ]),
  key: z.unknown(),
  index: z.number().int().min(0).max(255),
  scope: z
    .strictObject({
      worldId: z.number().int().positive().optional(),
      chatId: z.number().int().positive().optional(),
      characterId: z.string().max(64).optional(),
      priority: z.number().finite().optional(),
      timeoutMs: z.number().int().min(1).max(60_000).optional(),
    })
    .optional(),
})
const stages = z.enum([
  'input',
  'reply',
  'message',
  'speakers',
  'generation',
  'history',
  'historyPrefix',
  'lore',
  'blocks',
  'request',
  'tool',
  'commit',
])
const tool = z.strictObject({
  name: z.string(),
  description: z.string(),
  parameters: z.looseObject({ type: z.literal('object') }),
})

// Only JSON crosses the runtime boundary. Existing host validators still check callback results.
export function bindPlugin(context: PluginContext, value: unknown, invoke: Invoke) {
  const { method, key, index, scope } = subscription.parse(value)
  const { hooks } = context
  const name = () => z.string().min(1).max(200).parse(key)
  const stage = method === 'use' ? stages.parse(key) : method === 'on' ? name() : method
  const run = (input: unknown, signal?: AbortSignal) =>
    context.metrics.observe(stage, () => invoke(index, input, signal, method === 'action'))
  switch (method) {
    case 'action':
      return context.action(
        name(),
        (input) => run(input, input.signal) as ReturnType<Parameters<PluginContext['action']>[1]>,
      )
    case 'imageInput':
      return context.imageInput(name(), run)
    case 'imageTool': {
      const data = z.strictObject({ action: z.string(), tool }).parse(key)
      return context.imageTool(data.action, { ...data.tool, execute: run } as HookTool, scope)
    }
    case 'imagePrompt':
      return context.imagePrompt(name(), (items) => z.string().max(12000).optional().parse(run(items)), scope)
    case 'resource':
      return context.resource(run as Parameters<PluginContext['resource']>[0])
    case 'on': {
      const event = name()
      if (!/^[a-z]+\.[a-z]+$/.test(event)) throw new DomainError('PLUGIN_INVALID')
      return hooks.on(event as keyof HookEvents, (input) => run(input), scope)
    }
    case 'use':
      return hooks.use(stages.parse(key), run as Parameters<typeof hooks.use>[1], scope)
    case 'registerTool': {
      const definition = tool.parse(key)
      return hooks.registerTool({ ...definition, execute: run } as HookTool, scope)
    }
    case 'addPrompt':
      return hooks.addPrompt(name(), run as Parameters<typeof hooks.addPrompt>[1], scope)
    case 'addAsyncPrompt':
      return hooks.addAsyncPrompt(name(), run as Parameters<typeof hooks.addAsyncPrompt>[1], scope)
    case 'registerTokenCounter':
      return hooks.registerTokenCounter(name(), run as (text: string) => number)
    case 'registerProgram': {
      const program =
        typeof key === 'string'
          ? name()
          : z.strictObject({ name: z.string().min(1).max(64), example: z.string().trim().min(1).max(240) }).parse(key)
      return hooks.registerProgram(program, run as Parameters<typeof hooks.registerProgram>[1], scope)
    }
    case 'registerCommand':
      return hooks.registerCommand(name(), run as Parameters<typeof hooks.registerCommand>[1], scope)
    case 'registerMacro':
      return hooks.registerMacro(name(), run as Parameters<typeof hooks.registerMacro>[1], scope)
  }
}
