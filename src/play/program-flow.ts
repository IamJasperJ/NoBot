import { variableName } from '../../shared/variables.ts'
import { DomainError } from '../i18n/index.ts'
import { type Calculation, type Condition, invalid, type Program } from './program-plan.ts'

type Closure = Extract<Program[number], { type: 'define' }>
export class Scope {
  private readonly bindings = new Map<string, string | Closure>()
  readonly parent?: Scope
  readonly index?: number
  constructor(parent?: Scope, index = parent?.index) {
    this.parent = parent
    this.index = index
  }
  get(key: string): string | Closure | undefined {
    return this.bindings.get(key) ?? this.parent?.get(key)
  }
  declare(key: string, value: string | Closure) {
    if (this.bindings.has(key)) invalid()
    this.bindings.set(key, value)
  }
  assign(key: string, value: string): void {
    if (this.bindings.has(key)) this.bindings.set(key, value)
    else if (this.parent) this.parent.assign(key, value)
    else invalid()
  }
}

function limit(): never {
  throw new DomainError('COMMAND_BUDGET_EXCEEDED')
}
function compare(rule: Condition['rule'], left: string, right: string) {
  if (rule === 'truthy' || rule === 'not') {
    const on = !!left && !/^(?:off|false)$/i.test(left.trim()) && (!left.trim() || Number(left) !== 0)
    return rule === 'truthy' ? on : !on
  }
  const a = left.toLowerCase(),
    b = right.toLowerCase()
  if (rule === 'contains' || rule === 'excludes') return a.includes(b) === (rule === 'contains')
  const numeric = left.trim() !== '' && right.trim() !== '' && Number.isFinite(+left) && Number.isFinite(+right)
  if (rule === 'equal' || rule === 'different') return (numeric ? +left === +right : a === b) === (rule === 'equal')
  if (!numeric) invalid()
  switch (rule) {
    case 'above':
      return +left > +right
    case 'atLeast':
      return +left >= +right
    case 'below':
      return +left < +right
    case 'atMost':
      return +left <= +right
  }
}
function calculate(op: Calculation['operator'], values: number[]) {
  if (!values.every(Number.isFinite)) invalid()
  switch (op) {
    case 'add':
      return values.reduce((a, b) => a + b)
    case 'subtract':
      return values.reduce((a, b) => a - b)
    case 'multiply':
      return values.reduce((a, b) => a * b)
    case 'divide':
      return values[0]! / values[1]!
    case 'modulo':
      return values[0]! % values[1]!
    case 'minimum':
      return Math.min(...values)
    case 'maximum':
      return Math.max(...values)
  }
}
type Statement = Exclude<Program[number], { body: Program } | { type: 'local' | 'break' | 'calculate' | 'call' }>
type Render = (value: string, speaker?: string) => string

// All nested calls share one budget. Only the host callback may perform a persistent operation.
export function runProgram(
  plan: Program,
  host: {
    render: (scope: Scope, pipe: string) => Render
    variable: (name: string) => string | undefined
    perform: (step: Statement, render: Render) => string
  },
) {
  let steps = 512,
    writes = 100,
    lines = 32
  function run(code: Program, scope: Scope, pipe: string, depth: number): { result: string; stop: boolean } {
    if (depth > 12) limit()
    function resolve(text: string) {
      if (!text || Number.isFinite(+text)) return text
      const value = scope.get(text) ?? host.variable(text) ?? text
      return typeof value === 'string' ? value : invalid()
    }
    for (const item of code) {
      if (--steps < 0) limit()
      const render = host.render(scope, pipe)
      switch (item.type) {
        case 'local': {
          const key = variableName.parse(render(item.key))
          pipe = render(item.text)
          if (item.declare) scope.declare(key, pipe)
          else scope.assign(key, pipe)
          break
        }
        case 'calculate': {
          const number = calculate(
            item.operator,
            item.values.map((v) => Number(resolve(render(v)))),
          )
          if (!Number.isFinite(number)) invalid()
          pipe = String(number)
          break
        }
        case 'define':
          scope.declare(item.key, item)
          pipe = ''
          break
        case 'invoke':
        case 'call': {
          const target = item.type === 'invoke' ? item : scope.get(item.key)
          if (!target || typeof target === 'string') invalid()
          const child = new Scope(scope)
          const { parameters, body } = target
          const values = item.type === 'call' ? item.arguments : {}
          for (const key of Object.keys(values)) if (!Object.hasOwn(parameters, key)) invalid()
          for (const [key, value] of Object.entries(parameters)) child.declare(key, render(values[key] ?? value))
          pipe = run(body, child, pipe, depth + 1).result
          break
        }
        case 'break':
          return { result: item.text === undefined ? pipe : render(item.text), stop: true }
        case 'branch':
        case 'while':
        case 'repeat': {
          const test = 'condition' in item ? item.condition : undefined
          const left = test && render(test.left)
          const right = test?.right === undefined ? '' : render(test.right)
          const matches = () => !test || compare(test.rule, resolve(left!), resolve(right))
          if (item.type === 'branch') {
            const selected = matches() ? item.body : item.otherwise
            if (!selected) {
              pipe = ''
              break
            }
            const outcome = run(selected, new Scope(scope), pipe, depth + 1)
            if (outcome.stop) return outcome
            pipe = outcome.result
            break
          }
          const count = item.type === 'repeat' ? Number(render(item.count)) : undefined
          if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) invalid()
          if (count !== undefined && count > 100) limit()
          let last = ''
          for (let i = 0; (count === undefined || i < count) && matches(); i++) {
            if (i >= 100) limit()
            const outcome = run(item.body, new Scope(scope, item.type === 'repeat' ? i : scope.index), pipe, depth + 1)
            last = outcome.result
            if (outcome.stop) break
          }
          pipe = last
          break
        }
        default:
          if ((item.type === 'line' || item.type === 'visibility') && --lines < 0) limit()
          if (
            (item.type === 'write' ||
              item.type === 'remove' ||
              item.type === 'inject' ||
              item.type === 'clearPrompts') &&
            --writes < 0
          )
            limit()
          pipe = host.perform(item, render)
      }
    }
    return { result: pipe, stop: false }
  }
  return run(plan, new Scope(), '', 0).result
}
