import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'

export function actorsFor(store: ChatStore, chat: ChatCursor) {
  const actors = store.participants.summary(chat).filter((p) => p.controller === 'ai')
  return (key: string, byIndex = false) => {
    const direct = byIndex && /^\d+$/.test(key) ? actors[Number(key)] : actors.find((p) => p.id === key)
    if (direct) return direct
    const matches = actors.filter((p) => p.data.name === key)
    if (!key || matches.length !== 1) throw new DomainError('AMBIGUOUS_PARTICIPANT')
    return matches[0]!
  }
}

// 仅对原始输入分词，宏展开结果不参与命令或参数解析。
export function argumentsFor(source: string, keys: string[]) {
  const args = new Map<string, string>()
  let rest = source
  while (keys.length) {
    const match = /^(\w+)=("(?:[^"\\]|\\.)*"|[^\s"]+)(?:\s+|$)/.exec(rest)
    if (!match) break
    const key = match[1]!.toLowerCase()
    if (!keys.includes(key) || args.has(key)) throw new DomainError('UNEXPECTED_COMMAND_ARGUMENT')
    const raw = match[2]!
    const value = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(["\\])/g, '$1') : raw
    if (!value.trim()) throw new DomainError('UNEXPECTED_COMMAND_ARGUMENT')
    args.set(key, value)
    rest = rest.slice(match[0].length)
  }
  if (keys.length && /^\w+=/.test(rest)) throw new DomainError('UNEXPECTED_COMMAND_ARGUMENT')
  return { args, rest }
}

// 内置命令只处理单次操作，插件可注册自己的语法。
export function singleCommand(source: string) {
  let depth = 0
  let quoted = false
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\\') i++
    else if (source.startsWith('{{', i)) {
      depth++
      i++
    } else if (depth && source.startsWith('}}', i)) {
      depth--
      i++
    } else if (!depth && source[i] === '"') quoted = !quoted
    else if (!depth && !quoted && source[i] === '|') throw new DomainError('INVALID_COMMAND_SEQUENCE')
  }
  return source.replace(/\\\|/g, '|')
}
