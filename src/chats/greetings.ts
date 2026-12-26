import type { HookFlow } from '../hooks/flow.ts'
import { DomainError } from '../i18n/index.ts'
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
    const templates = lines.filter((line) => line.trim())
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
      return templates.flatMap((line, index) => {
        const text = render(line, true)
        return text ? [{ index, text }] : []
      })
    }

    function select(choice?: number | string, random?: () => number) {
      if (typeof choice === 'string') return render(choice, false)
      if (choice !== undefined) {
        const line = templates[choice]
        const text = line && render(line, false)
        if (!text) throw new DomainError('INVALID_GREETING')
        return text
      }

      // Stop at the first usable line. For a group, sample without replacement when a macro resolves to empty.
      const remaining = random ? templates.slice() : templates
      for (let i = 0; i < remaining.length; i++) {
        const index = random ? i + Math.floor(random() * (remaining.length - i)) : i
        const text = render(remaining[index]!, false)
        if (text) return text
        if (random) remaining[index] = remaining[i]!
      }
      return ''
    }

    return { preview, select }
  }

  function opening(choice?: GreetingChoice, random = Math.random) {
    if (choice === null) return []
    // An explicit choice selects only the first speaker. By default, group members greet in roster order.
    const speakers = choice === undefined ? actors : actors.slice(0, 1)
    return speakers.flatMap((speaker) => {
      const text = forSpeaker(speaker).select(choice, speakers.length > 1 ? random : undefined)
      return text ? [{ speaker, text }] : []
    })
  }

  return { actors, forSpeaker, opening }
}
