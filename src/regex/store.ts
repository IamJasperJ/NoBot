import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  type CardRuleSet,
  type RegexRule,
  type RuleSet,
  regexRule,
  ruleLimit,
  storedRules,
} from '../../shared/regex.ts'
import { regexOrder } from '../../shared/regex-order.ts'
import { joinMembers, memberFace } from '../chats/participant-store.ts'
import type { ChatCursor } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import type { PresetDraft } from '../prompt/store.ts'
import { transaction } from '../storage/database.ts'
import { PreferenceStore } from '../storage/preferences.ts'
import { type ProjectionRule, usesRegexMacros, validateRule } from './apply.ts'
import { parseCardRules } from './card.ts'
import { globalPatch, globalRules, replaceGlobal } from './global.ts'
import { presetRules } from './preset.ts'

function readRules(db: DatabaseSync, chat: ChatCursor): RuleSet {
  const row = db
    .prepare(`SELECT r.rules,r.revision,EXISTS(SELECT 1 FROM regex_paused WHERE chat_id=c.id) AS paused FROM chats c LEFT JOIN regex_rules r ON r.chat_id=c.id
    WHERE c.id=? AND c.world_id=?`)
    .get(chat.id, chat.worldId)
  if (!row) throw new DomainError('CHAT_NOT_FOUND')
  return row.rules === null
    ? { revision: 0, rules: [] }
    : {
        revision: Number(row.revision),
        rules: storedRules.parse(JSON.parse(String(row.rules))),
        ...(row.paused && { paused: true }),
      }
}

// Keep the card read-only. Only settings enumerate unapproved scripts. Chats load just approved cards and player names.
function cardRules(db: DatabaseSync, chat: ChatCursor, activeOnly: boolean) {
  const choices = db.prepare('SELECT character_id,fingerprint,enabled FROM card_regex WHERE chat_id=?').all(chat.id)
  if (activeOnly && !choices.length) return []
  const rows = db
    .prepare(`SELECT p.id,p.controller,p.character_id,${memberFace},
      CASE WHEN p.controller='ai' THEN a.definition -> '$.extensions.regex_scripts' END AS scripts,
      CASE WHEN p.controller='ai' THEN json_extract(a.definition,'$.v3.nickname') END AS nickname
    ${joinMembers} AND p.controller IS NOT NULL
    ${activeOnly ? "AND (p.controller='human' OR p.character_id IN (SELECT character_id FROM card_regex WHERE chat_id=$chat))" : ''}
    ORDER BY p.position,p.rowid`)
    .all({ world: chat.worldId, chat: chat.id })
  const user = String(rows.find((r) => r.controller === 'human')?.name ?? 'User')
  const result: { view: CardRuleSet; active: ProjectionRule[] }[] = []
  for (const row of rows) {
    if (typeof row.scripts !== 'string') continue
    const name = String(row.name)
    const characterId = String(row.character_id)
    // Bind approval to script content so only script changes require fresh consent.
    const fingerprint = createHash('sha256').update(row.scripts).digest('hex')
    const choice = choices.find((c) => c.character_id === characterId && c.fingerprint === fingerprint)
    if (activeOnly && !choice) continue
    const enabled = new Set<number>(choice ? JSON.parse(String(choice.enabled)) : [])
    const parsed = parseCardRules(JSON.parse(row.scripts), { char: String(row.nickname || name), user })
    if (!parsed.rules.length) continue
    const active: ProjectionRule[] = []
    const rules = parsed.rules.map(({ view, rule }) => {
      if (!rule || !enabled.has(view.index)) return view
      active.push({ ...rule, speakerId: String(row.id) })
      return { ...view, enabled: true }
    })
    result.push({ view: { characterId, name, fingerprint, rules, truncated: parsed.truncated }, active })
  }
  return result
}

export function projections(db: DatabaseSync, chat: ChatCursor, scope: RegexRule['scope'], draft?: PresetDraft) {
  const { revision, rules, paused } = readRules(db, chat)
  if (paused) return { revision, active: [], depthLimit: 0, dynamic: false }
  const global = globalRules(db)
  // Preserve provider order within each phase. Source rewrites feed both destinations
  // without persisting a transformed copy or performing an extra worker round-trip.
  const active: (RegexRule | ProjectionRule)[] = []
  const destination: (RegexRule | ProjectionRule)[] = []
  function include(rules: ProjectionRule[]) {
    for (const rule of rules) {
      if (rule.scope !== scope && rule.scope !== 'both') continue
      // Source processing precedes placement in the history. Only destination rules see message depth.
      if (rule.runOnEdit === undefined) destination.push(rule)
      else if (rule.minDepth == null && rule.maxDepth == null) active.push(rule)
      else active.push({ ...rule, minDepth: null, maxDepth: null })
    }
  }
  const cards = revision ? cardRules(db, chat, true) : []
  const preset = presetRules(db, chat, draft)
  for (const source of regexOrder) {
    switch (source) {
      case 'global':
        include(global.active)
        break
      case 'chat':
        for (const rule of rules) if (rule.enabled && rule.scope === scope) destination.push(rule)
        break
      case 'preset':
        if (preset) include(preset.active)
        break
      case 'card':
        for (const card of cards) include(card.active)
        break
    }
  }
  active.push(...destination)
  // Names, personas and rules affect earlier pages. Only depth-sensitive rules depend on new messages.
  const depthLimit = active.reduce((max, r) => Math.max(max, r.minDepth ?? 0, (r.maxDepth ?? -1) + 1), 0)
  const dynamic = scope === 'display' && usesRegexMacros(active)
  // Display macros can reference a default model even when the chat itself did not change.
  const defaultModel = dynamic ? new PreferenceStore(db).read().model : null
  const version =
    scope === 'display' && (global.active.length || cards.length || preset?.active.length || dynamic)
      ? createHash('sha256')
          .update(JSON.stringify([revision, dynamic ? chat.revision : 0, defaultModel, active]))
          .digest('hex')
      : revision
  return { revision: version, active, depthLimit, dynamic }
}

function setSelection(source: Pick<CardRuleSet, 'rules'>, enabled: number[]) {
  const selected = new Set(enabled)
  if (selected.size !== enabled.length || enabled.some((index) => !source.rules[index] || source.rules[index].problem))
    throw new DomainError('REGEX_INVALID')
  for (const rule of source.rules) rule.enabled = selected.has(rule.index)
}

export class RegexStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }
  global() {
    const { revision, rules } = globalRules(this.db)
    return { revision, rules: structuredClone(rules) }
  }
  replaceGlobal(input: unknown) {
    const { revision, rules } = globalPatch.parse(input)
    return replaceGlobal(this.db, revision, rules)
  }
  cardSelection(chat: ChatCursor) {
    return { revision: readRules(this.db, chat).revision, cards: cardRules(this.db, chat, false).map((c) => c.view) }
  }
  presetSelection(chat: ChatCursor) {
    const { revision, paused } = readRules(this.db, chat)
    return { revision, paused: !!paused, preset: presetRules(this.db, chat)?.view }
  }

  list(chat: ChatCursor): RuleSet {
    const local = readRules(this.db, chat)
    const cards = cardRules(this.db, chat, false).map((c) => c.view)
    const preset = presetRules(this.db, chat)?.view
    return { ...local, ...(cards.length ? { cards } : {}), ...(preset && { preset }) }
  }

  context(chat: ChatCursor, draft?: PresetDraft) {
    return projections(this.db, chat, 'context', draft).active
  }

  display(chat: ChatCursor) {
    return projections(this.db, chat, 'display')
  }

  private update(chat: ChatCursor, revision: number, change: (state: RuleSet) => void) {
    return transaction(this.db, () => {
      const current = this.list(chat)
      if (current.revision !== revision) throw new Conflict('REGEX_CONFLICT')
      change(current)
      this.db
        .prepare(`INSERT INTO regex_rules(chat_id,revision,rules) VALUES(?,?,?)
        ON CONFLICT(chat_id) DO UPDATE SET revision=excluded.revision,rules=excluded.rules`)
        .run(chat.id, revision + 1, JSON.stringify(current.rules))
      return { ...current, revision: revision + 1 }
    })
  }

  setPaused(chat: ChatCursor, revision: number, paused: boolean) {
    return this.update(chat, revision, (state) => {
      if (paused) {
        this.db.prepare('INSERT OR IGNORE INTO regex_paused(chat_id) VALUES(?)').run(chat.id)
        state.paused = true
      } else {
        this.db.prepare('DELETE FROM regex_paused WHERE chat_id=?').run(chat.id)
        delete state.paused
      }
    })
  }

  selectPreset(chat: ChatCursor, revision: number, presetId: string, fingerprint: string, enabled: number[] | null) {
    return this.update(chat, revision, (state) => {
      const { preset } = state
      if (!preset || preset.presetId !== presetId || preset.fingerprint !== fingerprint)
        throw new Conflict('REGEX_CONFLICT')
      if (enabled !== null) {
        setSelection(preset, enabled)
        preset.mode = 'custom'
        this.db
          .prepare(`INSERT INTO preset_regex(chat_id,preset_id,fingerprint,enabled) VALUES(?,?,?,?)
        ON CONFLICT(chat_id,preset_id) DO UPDATE SET fingerprint=excluded.fingerprint,enabled=excluded.enabled`)
          .run(chat.id, presetId, fingerprint, JSON.stringify(enabled))
      } else {
        this.db.prepare('DELETE FROM preset_regex WHERE chat_id=? AND preset_id=?').run(chat.id, presetId)
        preset.mode = 'default'
        for (const rule of preset.rules) rule.enabled = rule.defaultEnabled && !rule.problem
      }
    })
  }

  selectCard(chat: ChatCursor, revision: number, characterId: string, fingerprint: string, enabled: number[]) {
    return this.update(chat, revision, ({ cards }) => {
      const card = cards?.find((item) => item.characterId === characterId)
      if (!card || card.fingerprint !== fingerprint) throw new Conflict('REGEX_CONFLICT')
      setSelection(card, enabled)
      if (enabled.length)
        this.db
          .prepare(`INSERT INTO card_regex(chat_id,character_id,fingerprint,enabled) VALUES (?,?,?,?)
        ON CONFLICT(chat_id,character_id) DO UPDATE SET fingerprint=excluded.fingerprint,enabled=excluded.enabled`)
          .run(chat.id, characterId, fingerprint, JSON.stringify(enabled))
      else this.db.prepare('DELETE FROM card_regex WHERE chat_id=? AND character_id=?').run(chat.id, characterId)
    })
  }

  change(chat: ChatCursor, revision: number, id: string | undefined, input?: RegexRule): RuleSet {
    return this.update(chat, revision, ({ rules }) => {
      const index = id ? rules.findIndex((item) => item.id === id) : rules.length
      if (index < 0) throw new Conflict('REGEX_CONFLICT')
      if (input) {
        if (!id && rules.length >= ruleLimit) throw new DomainError('REGEX_LIMIT')
        const rule = regexRule.parse(input)
        validateRule(rule)
        rules[index] = { ...rule, id: id ?? randomUUID() }
        rules.sort((a, b) => a.priority - b.priority)
      } else {
        if (!id) throw new DomainError('REGEX_INVALID')
        rules.splice(index, 1)
      }
    })
  }
}
