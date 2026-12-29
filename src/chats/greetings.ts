import { hash } from 'node:crypto'
import type { HookFlow } from '../hooks/flow.ts'
import { DomainError } from '../i18n/index.ts'
import { hasMacros, splitTemplate } from '../macros/engine.ts'
import { cardVariables, expandTemplate, personaText } from '../prompt/templates.ts'
import type { ChatParticipant } from './participant.ts'

export type GreetingChoice = number | string | null

export type GreetingMember = Pick<ChatParticipant, 'id' | 'characterId' | 'controller' | 'muted' | 'data'> & {
  chatId: number | null
}

// Resolve the persona and speaker before rendering public greetings to protect private card fields.
export function greetingsFor<T extends GreetingMember>(
  members: T[],
  shared: boolean,
  scene: string,
  hooks?: { flow: HookFlow; worldId: number },
) {
  const user = members.find((p) => p.controller === 'human')
  const actors = members.filter((p) => p.controller === 'ai')
  const persona = personaText(user, shared)

  function forSpeaker(assistant: T) {
    const { data, chatId, characterId } = assistant
    const lines = [data.greeting, ...data.alternateGreetings]
    if (actors.length > 1 && data.v3) lines.push(...data.v3.group_only_greetings)
    // A macro can expand to nothing for one persona. Assign indices before that expansion.
    // 模板重排、动态宏和手动编辑不应改变已保存的剧情归属。相同模板按出现次序区分。
    const occurrences = new Map<string, number>()
    const choices = lines
      .filter((line) => line.trim())
      .map((line, index) => {
        const ordinal = occurrences.get(line) ?? 0
        occurrences.set(line, ordinal + 1)
        let source: string | undefined
        return {
          line,
          index,
          get source() {
            source ??= hash('sha256', `${ordinal}\n${line}`)
            return source
          },
        }
      })
    const target = { worldId: hooks?.worldId ?? null, chatId, characterId }
    const macros = {
      seed: `${target.worldId}/${chatId}/${characterId}`,
      now: Date.now(),
      resolve: hooks?.flow.macros(target),
    }
    const vars = cardVariables({ user, assistant }, actors, persona, scene, shared, macros)
    function render(template: string, preview: boolean) {
      const text = expandTemplate(template, vars, undefined, undefined, macros).trim()
      return text && hooks
        ? hooks.flow.message({ ...target, worldId: hooks.worldId, preview, kind: 'greeting', text })
        : text
    }

    function preview() {
      return choices.flatMap(({ line, index }) => {
        const text = render(line, true)
        return text ? [{ index, text }] : []
      })
    }

    function navigation(source: string, saved?: ReadonlyMap<string, number>) {
      if (choices.length < 2) return
      const active = choices.find((c) => c.source === source)
      if (!active) return
      const items = choices.flatMap(({ line, index, source }) => {
        // 有固定正文时无需执行预览宏，已经使用过的开场白以保存时的内容为准。
        if (
          index !== active.index &&
          !saved?.has(source) &&
          hasMacros(line) &&
          !splitTemplate(line).some((part) => typeof part === 'string' && part.trim()) &&
          !render(line, true)
        )
          return []
        return [{ index, source }]
      })
      if (items.length > 1) return { current: active.index, items }
    }
    function select(choice?: number | string, random?: () => number) {
      if (typeof choice === 'string') return { text: render(choice, false), source: undefined }
      if (choice !== undefined) {
        const item = choices[choice]
        if (!item) throw new DomainError('INVALID_GREETING')
        const text = render(item.line, false)
        if (!text) throw new DomainError('INVALID_GREETING')
        return { text, source: item.source }
      }

      // Stop at the first usable line. For a group, sample without replacement when a macro resolves to empty.
      const remaining = random ? choices.slice() : choices
      for (let i = 0; i < remaining.length; i++) {
        const index = random ? i + Math.floor(random() * (remaining.length - i)) : i
        const item = remaining[index]!
        const text = render(item.line, false)
        if (text) return { text, source: item.source }
        if (random) remaining[index] = remaining[i]!
      }
      return { text: '', source: undefined }
    }

    return {
      preview,
      select,
      navigation,
      sourceAt: (index: number) => choices[index]?.source,
      includes: (source: string) => choices.some((c) => c.source === source),
    }
  }

  function opening(choice?: GreetingChoice, random = Math.random) {
    if (choice === null) return []
    // An explicit choice selects only the first speaker. By default, group members greet in roster order.
    const speakers = choice === undefined ? actors : actors.slice(0, 1)
    return speakers.flatMap((speaker) => {
      const selected = forSpeaker(speaker).select(choice, speakers.length > 1 ? random : undefined)
      return selected.text ? [{ speaker, ...selected }] : []
    })
  }

  return { actors, forSpeaker, opening }
}
