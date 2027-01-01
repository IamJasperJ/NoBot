import { randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { getQuickJS, type QuickJSContext, type QuickJSHandle } from 'quickjs-emscripten'
import { z } from 'zod'
import type { PluginManifest } from '../../../shared/plugins.ts'
import { documentPatch } from '../../../shared/variables.ts'
import { DomainError } from '../../i18n/index.ts'
import type { ActionContext } from '../actions.ts'
import type { PluginContext } from '../instance.ts'
import { bindPlugin } from './bindings.ts'
import { adoptDocuments, packageText, pluginFiles } from './files.ts'
import { pluginRequest } from './network.ts'

export type SandboxScope = { data: string; admin: boolean }
const guest = readFileSync(new URL('./guest.js', import.meta.url), 'utf8')
const task = z.strictObject({
  method: z.enum(['file', 'sleep', 'http', 'profiles']),
  ticket: z.number().int().positive(),
  data: z.unknown(),
})
const profileQuery = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('get'), id: z.string() }),
  z.strictObject({ op: z.literal('findByName'), name: z.string() }),
])
const scan = z.strictObject({ marker: z.string().min(1).max(128), after: z.number().int().nonnegative().optional() })
const patch = z.strictObject({ world: z.number().int().positive(), token: z.string().max(256), patch: documentPatch })
const maxPayload = 24 * 1024 * 1024
const failure = () => new DomainError('PLUGIN_FAILED')
const denied = () => new DomainError('PLUGIN_CAPABILITY_DENIED')
type Call = {
  input: Partial<Pick<ActionContext, 'expand' | 'avatar' | 'replies'>>
  signal: AbortSignal
  result?: PromiseWithResolvers<unknown>
}

function encode(input: unknown) {
  const text = JSON.stringify(input)
  if (text.length > maxPayload) throw denied()
  return text
}

function taskError(error: unknown) {
  if (error instanceof DomainError) return error.code
  if (error instanceof Error && error.name === 'TimeoutError') return 'TIMED_OUT'
  if (error instanceof Error && error.message === 'FILE_CHANGED') return 'FILE_CHANGED'
  if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return 'FILE_EXISTS'
  return 'PLUGIN_CAPABILITY_DENIED'
}

// QuickJS owns its heap and module cache. There is no Node import, host object or host eval in the guest.
export async function activateGuest(
  context: PluginContext,
  manifest: PluginManifest,
  folder: string,
  scope: SandboxScope,
) {
  if (scope.admin && manifest.resources?.ownerFiles)
    await adoptDocuments(join(folder, manifest.resources.ownerFiles), scope.data, manifest.id, context.signal)
  const files = pluginFiles(scope.data, manifest.id)
  const engine = await getQuickJS()
  context.signal.throwIfAborted()
  const vm = engine.newContext()
  const runtime = vm.runtime
  runtime.setMemoryLimit(96 * 1024 * 1024)
  runtime.setMaxStackSize(512 * 1024)
  let deadline = performance.now() + 1000
  runtime.setInterruptHandler(() => performance.now() > deadline)
  let remaining = 2 * 1024 * 1024
  let forbidden = false
  runtime.setModuleLoader(
    (name) => {
      try {
        const source = packageText(folder, name, remaining)
        remaining -= Buffer.byteLength(source)
        return source
      } catch {
        return { error: denied() }
      }
    },
    (_base, request) => {
      if (!/^\.\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.mjs$/.test(request)) {
        forbidden = true
        return { error: denied() }
      }
      return request.slice(2)
    },
  )

  let dispatch: QuickJSHandle | undefined
  let serial = 0
  let outstanding = 0
  let callsLeft = 0
  const frames = new Map<number, Call>()
  const removals = new Map<number, () => void>()
  function close() {
    if (!vm.alive) return
    for (const call of frames.values()) call.result?.reject(failure())
    frames.clear()
    dispatch?.dispose()
    vm.dispose()
  }
  context.signal.addEventListener('abort', close, { once: true })

  function pump() {
    if (!runtime.hasPendingJob()) return
    const result = runtime.executePendingJobs(512)
    if (result.error) {
      result.error.dispose()
      throw failure()
    }
    if (runtime.hasPendingJob()) throw failure()
  }
  function send(data: unknown) {
    if (!dispatch || !vm.alive) throw failure()
    deadline = performance.now() + 300
    callsLeft = 1024
    const arg = vm.newString(encode(data))
    try {
      const result = vm.callFunction(dispatch, vm.undefined, arg)
      if (result.error) {
        result.error.dispose()
        throw failure()
      }
      try {
        if (vm.typeof(result.value) !== 'string') throw failure()
        const json = vm.getString(result.value)
        if (json.length > maxPayload) throw denied()
        return JSON.parse(json) as { pending?: boolean; value?: unknown }
      } finally {
        result.value.dispose()
      }
    } finally {
      arg.dispose()
    }
  }

  function invoke(index: number, value: unknown, signal: AbortSignal = context.signal, action = false): unknown {
    signal.throwIfAborted()
    if (frames.size >= 64) throw denied()
    const id = ++serial
    const frame: Call = { signal, input: (value ?? {}) as Call['input'] }
    frames.set(id, frame)
    try {
      const reply = send({ id, index, action, value })
      if (!reply.pending) {
        frames.delete(id)
        pump()
        return reply.value
      }
      const completion = Promise.withResolvers<unknown>()
      frame.result = completion
      const abort = () => completion.reject(failure())
      signal.addEventListener('abort', abort, { once: true })
      const promise = completion.promise.finally(() => {
        frames.delete(id)
        signal.removeEventListener('abort', abort)
      })
      try {
        pump()
      } catch (error) {
        completion.reject(error)
      }
      return promise
    } catch (error) {
      frames.delete(id)
      throw error
    }
  }

  function complete(data: unknown) {
    if (!vm.alive) return
    try {
      send(data)
      pump()
    } catch {
      for (const call of frames.values()) call.result?.reject(failure())
    }
  }

  async function run(method: z.infer<typeof task>['method'], data: unknown, signal: AbortSignal) {
    if (method === 'profiles') {
      const request = profileQuery.parse(data)
      if (request.op === 'list') return context.profiles.list()
      return request.op === 'get' ? context.profiles.get(request.id) : context.profiles.findByName(request.name)
    }
    if (method === 'file') return files(data, signal)
    if (method === 'sleep') return sleep(z.number().int().min(1).max(60000).parse(data), undefined, { signal })
    return pluginRequest(manifest, context, scope.admin, data, signal)
  }

  function handle(method: string, id: number, data: unknown, binary: QuickJSHandle | undefined) {
    const frame = frames.get(id)
    const signal = id === 0 ? context.signal : frame?.signal
    if (method === 'aborted') return !signal || signal.aborted
    if (!signal || signal.aborted) throw denied()
    switch (method) {
      case 'register': {
        const remove = bindPlugin(context, data, invoke)
        if (remove) removals.set((data as { index: number }).index, remove)
        return
      }
      case 'unregister':
        return removals.get(z.number().int().parse(data))?.()
      case 'complete': {
        const result = z.strictObject({ failed: z.boolean().optional(), value: z.unknown().optional() }).parse(data)
        if (result.failed) frame?.result?.reject(failure())
        else frame?.result?.resolve(result.value)
        return
      }
      case 'panel':
        return context.panel(data as Parameters<PluginContext['panel']>[0])
      case 'secret':
        return context.secret(z.string().max(64).parse(data))
      case 'asset': {
        const name = z.string().max(120).parse(data)
        if (!manifest.assets?.includes(name)) throw denied()
        return packageText(folder, name, 512 * 1024)
      }
      case 'task': {
        if (outstanding >= 12) throw denied()
        const request = task.parse(data)
        outstanding++
        void run(request.method, request.data, signal)
          .then(
            (value) => complete({ ticket: request.ticket, value }),
            (error) => complete({ ticket: request.ticket, error: taskError(error) }),
          )
          .finally(() => {
            outstanding--
          })
        return
      }
      case 'scan': {
        const args = scan.parse(data)
        return frame?.input.replies?.scan(args.marker, args.after)
      }
      case 'expand':
        return frame?.input.expand?.(z.string().max(80000).parse(data))
      case 'avatar':
        return frame?.input.avatar?.(z.enum(['user', 'character']).parse(data))
      case 'random':
        return randomInt(
          z
            .number()
            .int()
            .min(1)
            .max(2 ** 48 - 1)
            .parse(data),
        )
      case 'variables.read':
        return context.variables.read(z.number().int().positive().parse(data))
      case 'variables.update': {
        const args = patch.parse(data)
        return context.variables.update(args.world, args.token, args.patch)
      }
      case 'size':
        return Buffer.byteLength(z.string().parse(data))
      case 'image': {
        if (typeof data === 'string') return context.saveImage(Buffer.from(data, 'base64'))
        if (!binary) throw denied()
        const array = vm.getArrayBuffer(binary)
        try {
          return context.saveImage(array.value)
        } finally {
          array.dispose()
        }
      }
      default:
        throw denied()
    }
  }

  function exchange(vm: QuickJSContext) {
    return vm.newFunction('exchange', (method, id, json, binary) => {
      try {
        if (--callsLeft < 0 || !method || !id || !json) throw denied()
        const text = vm.getString(json)
        if (text.length > maxPayload) throw denied()
        const op = vm.getString(method)
        const data: unknown = JSON.parse(text)
        if (op === 'decode') {
          const args = z
            .strictObject({ value: z.string(), encoding: z.enum(['base64', 'utf8']).optional() })
            .parse(data)
          return vm.newArrayBuffer(Uint8Array.from(Buffer.from(args.value, args.encoding)).buffer)
        }
        const value = handle(op, vm.getNumber(id), data, binary)
        return vm.newString(encode({ value }))
      } catch (error) {
        return vm.newString(encode({ error: taskError(error) }))
      }
    })
  }

  try {
    const source = packageText(folder, 'index.mjs', remaining)
    remaining -= Buffer.byteLength(source)
    const evaluated = vm.evalCode(source, 'index.mjs', { type: 'module' })
    if (evaluated.error) {
      evaluated.error.dispose()
      throw forbidden ? denied() : failure()
    }
    const module = evaluated.value
    try {
      const activate = vm.getProp(module, 'activate')
      try {
        if (vm.typeof(activate) !== 'function') throw failure()
        const factory = vm.unwrapResult(vm.evalCode(guest, 'sdk.js', { type: 'global' }))
        const bridge = exchange(vm)
        try {
          dispatch = vm.unwrapResult(vm.callFunction(factory, vm.undefined, activate, bridge))
        } finally {
          factory.dispose()
          bridge.dispose()
        }
      } finally {
        activate.dispose()
      }
    } finally {
      module.dispose()
    }
    await context.metrics.observe('activate', () => invoke(-1, context.config))
  } catch (error) {
    close()
    throw error instanceof DomainError ? error : failure()
  }
}
