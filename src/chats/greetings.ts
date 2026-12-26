import type { HookFlow } from '../hooks/flow.ts'
import { DomainError } from '../i18n/index.ts'
import { cardVariables, expandTemplate, personaText } from '../prompt/templates.ts'
import type { ChatParticipant } from './participant.ts'

export type GreetingChoice = number | string | null

// Resolve the persona and speaker before rendering public greetings to protect private card fields.
export function greetingsFor(
  members: ChatParticipant[],
  shared: boolean,
  scene: string,
  hooks?: { flow: HookFlow; worldId: number },
) {
  const user = members.find((p) => p.controller === 'human')
  const actors = members.filter((p) => p.controller === 'ai')
  const persona = personaText(user, shared)
  function lines(assistant: ChatParticipant, custom?: string) {
    const { data } = assistant
    const options = custom !== undefined ? [custom] : [data.greeting, ...data.alternateGreetings]
    if (custom === undefined && actors.length > 1 && data.v3) options.push(...data.v3.group_only_greetings)
    const target = { worldId: hooks?.worldId ?? null, chatId: assistant.chatId, characterId: assistant.characterId }
    const macros = {
      seed: `${target.worldId}/${target.chatId}/${target.characterId}`,
      now: Date.now(),
      resolve: hooks?.flow.macros(target),
    }
    const vars = cardVariables({ user, assistant }, actors, persona, scene, shared, macros)
    return options.map((line) => expandTemplate(line, vars, undefined, undefined, macros).trim()).filter(Boolean)
  }
  function render(speaker: ChatParticipant, text: string, preview: boolean) {
    return hooks
      ? hooks.flow.message({
          worldId: hooks.worldId,
          chatId: speaker.chatId,
          characterId: speaker.characterId,
          preview,
          kind: 'greeting',
          text,
        })
      : text
  }

  function opening(choice?: GreetingChoice, random = Math.random) {
    if (choice === null) return []
    // An explicit choice selects only the first speaker. By default, group members greet in roster order.
    const speakers = choice === undefined ? actors : actors.slice(0, 1)
    return speakers.flatMap((speaker) => {
      const options = lines(speaker, typeof choice === 'string' ? choice : undefined)
      const index =
        typeof choice === 'number' ? choice : speakers.length > 1 ? Math.floor(random() * options.length) : 0
      const line = options[index]
      if (!line && typeof choice === 'number') throw new DomainError('INVALID_GREETING')
      return line ? [{ speaker, text: render(speaker, line, false) }] : []
    })
  }

  return { actors, lines, opening, render }
}
