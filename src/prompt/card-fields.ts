import type { ChatParticipant } from '../chats/participant.ts'
import type { Variables } from '../macros/engine.ts'
import type { Round } from './context.ts'

// Keep or drop each example dialogue as a whole, preserving multiline speech and actions.
export function dialogueExamples(text: string, expand: (value: string) => string) {
  return text
    .split(/<START>/gi)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 100)
    .map(expand)
}

export function formatExamples(value: string) {
  return dialogueExamples(value, (part) => `<START>\n${part}\n`).join('')
}

const labels = {
  description: 'Description',
  personality: 'Personality',
  scenario: 'Scenario',
  exampleDialogue: 'Example Messages',
} as const

// A group field can appear in both a preset macro and a prompt slot. Expand each member only once.
export function groupCards(
  round: Round,
  actors: ChatParticipant[],
  speaker: ChatParticipant | undefined,
  expand: (text: string, member: ChatParticipant) => string,
) {
  const { group } = round
  if (!speaker || !group) return
  const join = group.cards === 'join' || group.cards === 'joinMuted'
  if (!join && !group.examples.trim()) return
  const { prefix, suffix } = group
  const members = round.shared ? [speaker] : actors
  function prepare(member: ChatParticipant, label: string, value: string) {
    const render = (s: string) => expand(s.replace(/<FIELDNAME>/gi, label), member)
    return render(prefix) + render(value) + render(suffix)
  }
  function collect(field: keyof typeof labels, override?: string) {
    let result: string | undefined
    return () => {
      if (result !== undefined) return result
      if (override?.trim() && speaker) {
        result = expand(override.trim(), speaker)
        return result
      }
      const parts: string[] = []
      for (const member of members) {
        let value = member.data[field].trim()
        if (!value) continue
        if (field === 'exampleDialogue' && !value.startsWith('<START>')) value = `<START>\n${value}`
        parts.push(prepare(member, labels[field], value))
      }
      result = parts.join('\n')
      return result
    }
  }
  const description = collect('description')
  const personality = collect('personality')
  const scenario = collect('scenario', round.scene)
  const examples = collect('exampleDialogue', group.examples)
  const variables: Variables = {
    mesexamplesraw: examples,
    mesexamples: () => formatExamples(examples()),
  }
  if (join)
    Object.assign(variables, {
      description,
      chardescription: description,
      personality,
      charpersonality: personality,
      scenario,
      charscenario: scenario,
    })
  return {
    variables,
    examples,
    joined: join ? { description, personality, scenario, prepare } : undefined,
  }
}
