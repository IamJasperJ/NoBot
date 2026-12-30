import { expandTemplate, type MacroOptions, type ReadOnlyOutlets, type Variables } from '../macros/engine.ts'

export { expandTemplate, type MacroOptions } from '../macros/engine.ts'

import type { ChatParticipant, Speakers } from '../chats/participant.ts'
import { participantNames } from '../macros/names.ts'
import type { Limits } from './budget.ts'
import { formatExamples, groupCards } from './card-fields.ts'
import type { Round } from './context.ts'

export function budgetFields(budget: Limits) {
  return {
    maxcontext: String(budget.window),
    maxcontexttokens: String(budget.window),
    maxprompt: String(budget.available),
    maxprompttokens: String(budget.available),
    maxresponse: String(budget.output),
    maxresponsetokens: String(budget.output),
  }
}

// Greetings, presets, and cards share the same names. In groups, {{char}} always means the current speaker.
type CardMember = Pick<ChatParticipant, 'id' | 'data' | 'muted'>
type CardSpeakers = { user?: CardMember; assistant?: CardMember }
export function speakerNames({ user, assistant }: CardSpeakers, actors: CardMember[]) {
  const player = user?.data.name || 'User'
  const char = assistant?.data.v3?.nickname || assistant?.data.name || 'NoBot'
  return participantNames(
    player,
    char,
    actors.map((a) => ({ id: a.id, name: a.data.name, muted: a.muted })),
    assistant?.id,
  )
}

export function personaText(user: CardMember | undefined, shared: boolean) {
  if (!user) return ''
  if (shared) return user.data.publicDescription
  return [user.data.description, user.data.personality, user.data.scenario].filter(Boolean).join('\n')
}

// Resolve names inside each field on demand to skip unused examples and prevent recursive references.
export function cardVariables(
  speakers: CardSpeakers,
  actors: CardMember[],
  persona: string,
  scene = '',
  publicOnly = false,
  options?: MacroOptions,
): Variables {
  const names = speakerNames(speakers, actors)
  const data = speakers.assistant?.data
  function field(text = '') {
    let value: string | undefined
    return () => {
      value ??= expandTemplate(text, names, undefined, undefined, options)
      return value
    }
  }
  const profile = publicOnly ? undefined : data
  const examples = field(profile?.exampleDialogue)
  const description = field(publicOnly ? data?.publicDescription : data?.description)
  const personality = field(profile?.personality)
  const scenario = field(scene || profile?.scenario)
  const notes = field(profile?.creatorNotes)
  const version = profile?.characterVersion ?? ''
  const depth = profile?.extensions.depth_prompt
  const first = (args: readonly string[]) => {
    if (args.length > 1 || (args.length && !/^[0-9]+$/.test(args[0]!))) return
    const index = Number(args[0] ?? 0)
    return field(index ? profile?.alternateGreetings[index - 1] : profile?.greeting)()
  }
  return {
    ...names,
    persona: field(persona),
    description,
    chardescription: description,
    personality,
    charpersonality: personality,
    scenario,
    charscenario: scenario,
    charprompt: field(profile?.systemPrompt),
    charinstruction: field(profile?.postHistoryInstructions),
    charcreatornotes: notes,
    creatornotes: notes,
    chardepthprompt: field(
      depth && typeof depth === 'object' && 'prompt' in depth && typeof depth.prompt === 'string' ? depth.prompt : '',
    ),
    charversion: version,
    char_version: version,
    version,
    charfirstmessage: first,
    greeting: first,
    mesexamplesraw: examples,
    mesexamples: () => formatExamples(examples()),
  }
}

export function macros(
  round: Round,
  { user, assistant }: Speakers,
  outlets?: ReadOnlyOutlets,
  options?: MacroOptions & { fields?: Variables },
) {
  const actors = round.actors.filter((a) => round.selected.preset.includeMuted || !a.muted || assistant?.id === a.id)
  const unsupported = new Set<string>()
  const persona = personaText(user, round.shared)
  const variables = new Map<ChatParticipant | undefined, Variables>()
  function expand(
    text: string,
    original = '',
    as = assistant,
    fields: Record<string, string> = {},
    block?: string | NonNullable<MacroOptions['variables']>,
    memberOnly = false,
  ): string {
    let vars = variables.get(as)
    if (!vars) {
      vars = cardVariables({ user, assistant: as }, actors, persona, round.scene, false, options)
      variables.set(as, vars)
    }
    return expandTemplate(
      text,
      {
        ...vars,
        ...(!memberOnly && as === assistant && cards?.variables),
        ...options?.fields,
        original,
        world: round.world?.name ?? '',
        location: round.location?.name ?? '',
        storytime: round.storyTime ?? '',
        ...fields,
      },
      unsupported,
      outlets,
      typeof block === 'object'
        ? { ...options, variables: block }
        : block && options?.variables
          ? { ...options, block }
          : options,
    )
  }
  const cards = groupCards(round, actors, assistant, (text, member) => expand(text, '', member, {}, undefined, true))
  function format(field: 'personality' | 'scenario' | 'worldInfo', value: string, actor = assistant) {
    const pattern = round.selected.preset.formats[field]
    if (!pattern) return value
    // Expand the outer template once so inserted card and lore text cannot trigger another expansion.
    const template = field === 'worldInfo' ? pattern.replaceAll('{0}', '{{worldInfo}}') : pattern
    return expand(template, '', actor, { [field.toLowerCase()]: value })
  }
  let marker: string | undefined
  const exampleMarker = () => {
    marker ??= expand(round.selected.preset.formats.newExampleChat)
    return marker
  }
  const example = (part: string) => [exampleMarker(), part].filter(Boolean).join('\n')
  const presetText = (id: string, text: string, fields?: Record<string, string>) => {
    const result = expand(text, '', assistant, fields, id)
    if (!result.trim() || ['main', 'jailbreak', 'groupNudge', 'continueNudge', 'follow'].includes(id))
      options?.variables?.finishBlock?.(id)
    return result
  }
  const loreText = (text: string, resolve: NonNullable<MacroOptions['variables']>['resolve']) =>
    expand(text, '', assistant, {}, { resolve })
  return {
    persona,
    expand,
    loreText,
    presetText,
    format,
    example,
    exampleMarker,
    unsupported,
    cards,
    publicNames: () => speakerNames({ user, assistant }, actors),
  }
}
