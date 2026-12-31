import { contentText, type Message } from '@earendil-works/pi-ai'
import { z } from 'zod'
import type { PromptInjection } from '../../shared/generation.ts'
import { defaultPersonaInjection } from '../../shared/persona.ts'
import type { BookActivation, DialogueView, PromptFilter } from '../../shared/prompt-channel.ts'
import { DomainError } from '../i18n/index.ts'
import { type Activated, activationSteps, insertionOrder } from '../lore/activation.ts'
import { loreBudget } from '../lore/settings.ts'
import type { LoreEntry } from '../lore/store.ts'
import type { MacroState } from '../macros/engine.ts'
import type { SpeakerVariables } from '../variables/runtime.ts'
import type { Block } from './blocks.ts'
import { dialogueExamples } from './card-fields.ts'
import type { Round } from './context.ts'
import { type Customization, selectLore } from './customize.ts'
import { type HistoryInput, isDialogue, scanHistory } from './history.ts'
import { type Definition, noteSchema, promptRole } from './preset.ts'
import { macros } from './templates.ts'
import type { TokenMeter } from './token-counter.ts'
import { compute, type Result } from './work.ts'

const defaultNote = noteSchema.parse({ text: '' })
const depthPrompt = z.object({
  prompt: z.string().max(12000),
  depth: z.number().int().min(0).max(500).default(4),
  role: promptRole.default('system'),
})

export function macroHistory(messages: Message[], now: number, text?: string) {
  const history = messages
    .filter(isDialogue)
    .map((m) => ({ role: m.role, text: contentText(m.content), timestamp: m.timestamp }))
  if (text !== undefined) history.push({ role: 'user', text, timestamp: now })
  return history
}

const injectionBlock: Record<LoreEntry['position'], string> = {
  before: 'worldInfoBefore',
  after: 'worldInfoAfter',
  depth: 'chatHistory',
  noteBefore: 'authorsNote',
  noteAfter: 'authorsNote',
  exampleBefore: 'dialogueExamples',
  exampleAfter: 'dialogueExamples',
  outlet: '',
}
interface Context {
  projectWorld?: HistoryInput['dialogue']['projectWorld']
  injections?: readonly PromptInjection[]
  state?: MacroState
  now: number
  locale?: 'zh' | 'en'
  randomSeed?: string
  fields: Record<string, string>
  promptFilter?: PromptFilter
  restored?: DialogueView
  previous: Message[]
  scan: { messages: Message[]; text?: string }
  text?: string
  maxContext: number
  trigger: string
  quietPrompt?: string
  enabled: ReadonlyMap<string, Definition>
  meter?: TokenMeter
  hooks?: Customization
  variables?: SpeakerVariables
}

// Resolve outlets separately for each speaker. Their contents belong only in the current prompt.
export function* prepareWorldInfo(
  round: Round,
  index: number,
  {
    projectWorld,
    state,
    injections,
    previous,
    promptFilter,
    restored,
    scan,
    text,
    maxContext,
    trigger,
    quietPrompt,
    enabled,
    meter,
    hooks,
    variables,
    now,
    locale,
    randomSeed,
    fields,
  }: Context,
) {
  const { preset } = round.selected
  const person = round.participants[index]!
  const { speakers } = person
  const char = speakers.assistant?.data
  const excluded: { id: string; reason: string; label?: string }[] = []
  const outlets = new Map<string, Activated[]>()
  const references = new Set<Activated>()
  const outletLookup = {
    get(name: string) {
      const entries = outlets.get(name)
      if (!entries) return
      for (const item of entries) references.add(item)
      return entries.map((a) => a.text).join('\n')
    },
  }
  const macroOptions = {
    state: state ?? { lastGenerationType: trigger },
    pendingMessages: text === undefined ? 0 : 1,
    now,
    locale,
    randomSeed,
    fields,
    seed: hooks ? `${hooks.context.worldId}/${hooks.context.chatId ?? 0}` : '',
    resolve: hooks?.flow.macros(hooks.context),
    variables,
    get history() {
      recentText ??= macroHistory(previous, now, text)
      return recentText
    },
  }
  let recentText: ReturnType<typeof macroHistory> | undefined
  const templates = macros(round, speakers, outletLookup, macroOptions)
  const { persona, expand, format, example } = templates
  const depth = depthPrompt.safeParse(char?.extensions.depth_prompt)
  const injection = person.personaInjection ?? defaultPersonaInjection
  const { position } = injection
  const atNote = position === 'noteBefore' || position === 'noteAfter'
  const note = round.authorNote ?? (atNote ? defaultNote : undefined)
  const useNote =
    !!note?.interval && (note.interval === 1 || (round.clock.turn > 0 && round.clock.turn % note.interval === 0))
  const silent = new Set<string>()
  const silentTimers: string[] = []
  const positions = new Map<string, Activated[]>()
  const activated: { key: string; title: string; reason: Activated['reason']; position: LoreEntry['position'] }[] = []
  const sharedEntries: BookActivation[] = []
  let scanReport: { budget: number; overflowed: boolean; state?: number; passes?: number; start?: number } | undefined
  const books = hooks?.flow.has('lore') ? selectLore(hooks, person.books) : person.books
  if (books.length) {
    const {
      accepted,
      excluded: unused,
      summary,
    } = yield* activationSteps(books, {
      meter,
      recent: scanHistory(scan.messages, scan.text, speakers, preset.includeNames),
      trigger,
      vectors: round.vectors,
      settings: preset,
      maxContext,
      expand: (value) => expand(value),
      evaluate: variables
        ? ({ key, entry }, body) => {
            if (entry.position !== 'outlet' && !enabled.has(injectionBlock[entry.position]))
              return { text: expand(body) }
            return variables.evaluateLore(key, (resolve) => templates.loreText(body, resolve))
          }
        : undefined,
      turn: round.clock.length + index,
      previous: round.clock.previous,
      fields: {
        personaDescription: expand(persona),
        characterDescription: expand(char?.description ?? ''),
        characterPersonality: expand(char?.personality ?? ''),
        characterDepthPrompt: depth.success ? expand(depth.data.prompt) : '',
        scenario: expand(round.scene || char?.scenario || ''),
        creatorNotes: char?.creatorNotes,
        injected: [
          quietPrompt ?? '',
          useNote && note?.scan && enabled.has('authorsNote') ? expand(note.text) : '',
          ...(injections ?? []).filter((p) => p.should_scan).map((p) => p.content),
        ]
          .filter(Boolean)
          .join('\n'),
      },
    })
    for (const { key, entry, reason, publicReference } of accepted) {
      activated.push({ key, title: entry.title, reason, position: entry.position })
      if (promptFilter && publicReference) sharedEntries.push(publicReference)
    }
    // Pass counts and global overflow may reveal hidden books. Only report them for fully public scans.
    if (books.every((item) => item.publicReference)) {
      scanReport = {
        budget: summary.budget,
        overflowed: summary.overflow,
        passes: summary.passes,
        start: summary.startedAt,
        state: summary.lastPass === 'initial' ? 1 : summary.lastPass === 'recursive' ? 2 : 3,
      }
    }
    if (unused.length) {
      const titles = new Map(books.map(({ key, entry }) => [key, entry.title]))
      for (const item of unused)
        excluded.push({ id: item.key, reason: item.reason, label: titles.get(item.key) || undefined })
    }
    // Scan and budget the original lore. Substitutions only affect the final context.
    const ordered = insertionOrder(accepted)
    const projected =
      projectWorld &&
      (yield* projectWorld(
        ordered.map(({ text, entry }) => ({
          role: 'world',
          text,
          speakerId: speakers.assistant?.id,
          depth: entry.position === 'depth' ? entry.depth : undefined,
        })),
      ))
    for (const [i, original] of ordered.entries()) {
      const text = projected?.[i]?.text ?? original.text
      if (original.text && !text) {
        excluded.push({ id: original.key, reason: 'regex', label: original.entry.title })
        continue
      }
      const item = text === original.text ? original : { ...original, text }
      const { position, outletName } = item.entry
      const map = position === 'outlet' ? outlets : positions
      const name = position === 'outlet' ? outletName : position
      if (!name) continue
      const list = map.get(name) ?? []
      list.push(item)
      map.set(name, list)
    }
  }

  // 世界书只扫描本轮原始对话。扫描结束后，插件可以更新宏所见的临时对话，
  // 但不能改变已经命中的条目、用户原文或尚未裁剪的模型历史。
  if (promptFilter) {
    // Expose only public names and request metadata to scripts.
    const actor = round.actors.findIndex((member) => member.id === speakers.assistant?.id)
    const answer = yield* compute(
      () => {
        throw new DomainError('PLUGIN_PROMPT_FAILED')
      },
      (signal) =>
        promptFilter(
          {
            stage: 'context',
            speaker: index,
            environment: {
              names: templates.publicNames(),
              actor: actor < 0 ? undefined : actor,
              now,
              offset: new Date(now).getTimezoneOffset(),
              locale,
              trigger,
              isMobile: state?.isMobile,
              firstDisplayed: state?.firstDisplayedMessageId,
              firstIncluded: state?.firstIncludedMessageId,
              model: fields.model ?? '',
            },
            text,
            restored,
            activated: sharedEntries,
            scan: scanReport ?? { budget: loreBudget(preset, maxContext), overflowed: false },
          },
          signal,
        ),
    )
    if (answer.stage !== 'context') throw new DomainError('PLUGIN_PROMPT_FAILED')
    for (const role of ['user', 'assistant'] as const) {
      const value =
        answer[role] ??
        (role === 'user' || trigger === 'swipe' || trigger === 'regenerate' ? restored?.[role] : undefined)
      if (value === undefined) continue
      const last = macroOptions.history.findLast((m) => m.role === role)
      if (last) last.text = value
    }
  }

  function emitLore(
    position: LoreEntry['position'],
    p: Pick<Definition, 'role' | 'order'>,
    add: (text: string, options: Partial<Block>) => void,
  ) {
    const group = positions.get(position)
    if (!group) return
    // An assignment without visible text participates only when its injection position is enabled.
    const items = group.filter((item) => {
      if (!item.text) {
        silent.add(item.key)
        if (item.timed) silentTimers.push(item.key)
      }
      return !!item.text
    })
    if (!items.length) return
    const emit = (lines: Activated[], value: string, options: Partial<Block> = {}) =>
      add(value, {
        id: 'lore',
        source: lines[0]!.key,
        lore: lines,
        priority: 80,
        lorePriority: lines.reduce((n, line) => Math.max(n, line.entry.priority), -Infinity),
        ...options,
      })
    if (position === 'depth') {
      const grouped = new Map<string, Activated[]>()
      for (const item of items) {
        const key = `${item.entry.depth}/${item.entry.role}`
        const lines = grouped.get(key) ?? []
        lines.push(item)
        grouped.set(key, lines)
      }
      for (const lines of grouped.values()) {
        const { depth, role } = lines[0]!.entry
        emit(lines, lines.map((a) => a.text).join('\n'), { placement: depth, role })
      }
    } else if (position.startsWith('example')) {
      for (const item of items) {
        const parts = dialogueExamples(item.text, (part) => example(part))
        emit([item], parts.join('\n'))
      }
    } else {
      const value = items.map((a) => a.text).join('\n')
      if (position.startsWith('note'))
        emit(items, value, {
          placement: note?.depth ?? 4,
          role: note?.role ?? p.role,
          order: note?.order ?? p.order,
        })
      else emit(items, format('worldInfo', value))
    }
  }

  return {
    ...templates,
    silent,
    silentTimers,
    outletLookup,
    macroOptions,
    loreKeys: activated.map((item) => item.key),
    activated,
    scanReport,
    references,
    excluded,
    emitLore,
    note: useNote ? note : undefined,
    personaPosition: position,
    personaTarget:
      position === 'depth'
        ? { ...injection, order: 100 }
        : atNote && useNote && enabled.has('authorsNote')
          ? note
          : undefined,
    depth,
  }
}

export type WorldInfo = Result<ReturnType<typeof prepareWorldInfo>>
