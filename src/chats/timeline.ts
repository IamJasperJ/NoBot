import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToServer } from 'node:timers/promises'
import { chatPageSize, historyOutlineLimit } from '../../shared/generation.ts'
import { imagePrefix } from '../../shared/images.ts'
import type { DisplaySource } from '../../shared/plugins.ts'
import type { FileSummary } from '../../shared/text-files.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { chatMacros } from '../macros/chat.ts'
import type { MessageKind } from '../play/schema.ts'
import type { Line, Projected } from '../regex/execute.ts'
import { createProjection } from '../regex/project.ts'
import { projections } from '../regex/store.ts'
import { worldRules } from '../worlds/world.ts'
import { sameSpeaker } from './alternatives.ts'
import { ancestors, branchRanges, segments } from './branch-path.ts'
import { commandColumn, textSource } from './command-input.ts'
import { metadataDisplay } from './display.ts'
import { hydrateIllustrations, type ImportedGallery, removeIllustration, setIllustrations } from './illustrations.ts'
import { attachments, imageColumn } from './images.ts'
import type { ReplyInfo } from './message.ts'
import { decodeMetadata, type Fields, messageFields, publicReasoning, swipeFields } from './metadata.ts'
import { memberFace } from './participant-store.ts'
import { type ChatSearch, messageSearch, searchWorld } from './search.ts'
import type { ChatCursor } from './store.ts'
import { fileSummaries, fileSummaryColumn } from './text-files.ts'
import { finish } from './transcript.ts'

export function playerTurns(db: DatabaseSync, chat: ChatCursor) {
  if (chat.leaf === null) return 0
  const row = db
    .prepare(`SELECT t.turn FROM message_turns t JOIN messages m ON m.id=t.message_id
    JOIN chats c ON c.id=m.chat_id WHERE t.message_id=? AND c.id=? AND c.world_id=?`)
    .get(chat.leaf, chat.id, chat.worldId)
  return Number(row?.turn ?? 0)
}

export interface Face {
  id: string
  name: string
  avatar: string | null
}
export interface ChatListQuery {
  limit?: number
  after?: number
  character?: string
  group?: string
  q?: string
}
export interface ChatSummary {
  groupAvatar?: string
  revision: number
  id: number
  title: string
  leaf: number | null
  preview: string | null
  speakerName: string | null
  updatedAt: number
  pinned: boolean
  actors: Face[]
}

export interface VisibleMessage {
  greeting?: 'branch' | 'initial'
  illustrations?: { urls: string[]; index: number }
  images?: string[]
  files?: FileSummary[]
  id: number
  parentId: number | null
  kind: MessageKind
  excluded: boolean
  role: 'user' | 'assistant'
  speakerId: string | null
  speakerName: string | null
  content: string
  reasoning?: { text: string; edited: boolean; display?: string }
  displayContent?: string
  metadataDisplay?: true
  displayRevision?: number | string
  displayError?: string
  displayRule?: Projected['error']
  displayDepth?: number
  createdAt: number
  editedAt: number | null
  starred: boolean
  info: ReplyInfo | null
}

interface PublicMessage {
  extra?: Fields
  swipeExtras?: Fields[]
  timestamp: number
  index: number
  id: number
  role: string
  name: string | null
  text: string
  system?: true
  swipe?: number
  swipes?: string[]
}

function stringOrNull(value: unknown) {
  return typeof value === 'string' ? value : null
}

// History and swipes expose only text and extra. Keep attachment bodies, imported
// transcripts and other metadata outside the JS heap and both transfer budgets.
const publicContent = (alias: 'm' | 's') =>
  `${alias}.content, (SELECT x.data -> '$.extra' FROM message_metadata x WHERE x.message_id=${alias}.id) AS extra`

function publicWindow() {
  let remaining = 512000
  return (row: Record<string, unknown>) => {
    const text = String(row.content)
    const json = stringOrNull(row.extra)
    remaining -= text.length + (json?.length ?? 0)
    if (remaining < 0) return
    return { text, extra: json ? (JSON.parse(json) as Fields) : undefined }
  }
}

// One JSONL floor has one visibility flag for all swipes. A public row must never include hidden siblings.
const sibling = `${sameSpeaker} AND s.excluded=0`
const sameVisibility = `${sameSpeaker} AND s.excluded=m.excluded`
const swipeColumn = (metadata: boolean) => `CASE WHEN m.role='assistant' AND m.kind IN ('dialogue','character')
  AND EXISTS (SELECT 1 FROM messages s WHERE ${sameVisibility} AND s.id<>m.id)
  THEN (SELECT json_group_array(json_object('id',s.id,'text',s.content,'original',o.original,'time',s.created_at${metadata ? ",'metadata',(SELECT data FROM message_metadata x WHERE x.message_id=s.id)" : ''}) ORDER BY s.id)
        FROM messages s LEFT JOIN message_sources o ON o.message_id=s.id WHERE ${sameVisibility}) END`

type GalleryRow = { id: number; illustrations?: ImportedGallery }
type ExportSwipe = GalleryRow & {
  text: string
  original: string | null
  time: number
  metadata?: string
}
type ExportFloor = GalleryRow & { row: Record<string, unknown>; choices?: ExportSwipe[] }

function swipeData(rows: ExportSwipe[] | undefined, selected: number) {
  if (!rows) return
  return {
    swipe_id: rows.findIndex((row) => row.id === selected),
    swipes: rows.map((row) => row.original ?? row.text),
    swipe_info: rows.map((row) => ({
      ...swipeFields(decodeMetadata(row.metadata)),
      send_date: new Date(row.time).toISOString(),
      ...(row.illustrations && { nobot_gallery: row.illustrations }),
      ...(row.original !== null && { nobot_rendered: row.text }),
    })),
  }
}

// Resolve gallery IDs for a bounded window in two indexed reads. Never load
// the underlying bytes or media belonging to a hidden sibling.
function* exportPage(db: DatabaseSync, page: ExportFloor[], galleries: boolean) {
  if (galleries)
    hydrateIllustrations(
      db,
      page.flatMap<GalleryRow>((floor) => floor.choices ?? [floor]),
    )
  for (const { row, id, choices, illustrations } of page) {
    const swipes = swipeData(choices, id)
    const gallery = illustrations ?? swipes?.swipe_info[swipes.swipe_id]?.nobot_gallery
    yield {
      user: row.role === 'user',
      excluded: Boolean(row.excluded),
      narrator: row.kind === 'narrator',
      name: stringOrNull(row.speaker_name),
      ...attachments(row.image_ids),
      ...(gallery && { gallery }),
      text: String(row.original ?? row.content),
      ...(row.original !== null && { rendered: String(row.content) }),
      timestamp: Number(row.created_at),
      metadata: messageFields(decodeMetadata(row.metadata)),
      swipes,
    }
  }
  page.length = 0
}

// List chats from leaf and participant summaries. Walk ancestors only when loading a page of messages.
export class Timeline {
  private db: DatabaseSync
  private readonly hooks?: HookBus
  private presentation = metadataDisplay()
  private readonly viewState
  private decorations = 0

  constructor(db: DatabaseSync, hooks?: HookBus) {
    this.db = db
    this.hooks = hooks
    // Separate read-only presentation changes from the optimistic lock on conversation writes.
    // No messages, rule bodies or character definitions are needed for revalidation.
    this.viewState = db.prepare(`SELECT data_version,
      coalesce((SELECT revision FROM regex_rules WHERE chat_id=?),0) AS local_rules,
      coalesce((SELECT revision FROM global_regex WHERE id=1),0) AS global_rules
      FROM pragma_data_version`)
  }

  presentationVersion(chat: ChatCursor) {
    const state = this.viewState.get(chat.id)!
    return [
      state.data_version,
      state.local_rules,
      state.global_rules,
      this.presentation.revision,
      this.decorations,
    ].join('.')
  }

  list(worldId: number, query: ChatListQuery = {}): ChatSummary[] {
    const conditions = ['c.world_id=$world']
    const args: Record<string, number | string> = { world: worldId, size: query.limit ?? -1 }
    if (query.after !== undefined) {
      const anchor = this.db
        .prepare('SELECT pinned,updated_at FROM chats WHERE world_id=? AND id=?')
        .get(worldId, query.after)
      if (!anchor) throw new DomainError('STALE_LIST')
      conditions.push('(c.pinned,c.updated_at,c.id)<($pinned,$time,$after)')
      Object.assign(args, { pinned: anchor.pinned, time: anchor.updated_at, after: query.after })
    }
    if (query.group) {
      conditions.push('c.id IN (SELECT chat_id FROM group_sessions WHERE group_id=$group AND world_id=$world)')
      args.group = query.group
    }
    if (query.character) {
      conditions.push(
        `c.id IN (SELECT chat_id FROM chat_participants WHERE character_id=$character AND controller='ai')`,
      )
      args.character = query.character
    }
    if (query.q) {
      conditions.push('instr(lower(c.title),lower($query))>0')
      args.query = query.q
    }
    const rows = this.db
      .prepare(`
      SELECT c.id, c.revision, c.title, c.active_leaf_id AS leaf, c.pinned, c.updated_at,
        (SELECT g.avatar_id FROM group_sessions s JOIN group_details g ON g.group_id=s.group_id WHERE s.chat_id=c.id) AS group_avatar,
        substr(m.content,1,100) AS preview, m.speaker_name
      FROM chats c LEFT JOIN messages m ON m.id=c.active_leaf_id
      WHERE ${conditions.join(' AND ')} ORDER BY c.pinned DESC,c.updated_at DESC,c.id DESC LIMIT $size
    `)
      .all(args)
    if (!rows.length) return []
    // Select a page by pin status and time, then fetch members for those chats in one batch.
    const members = this.db
      .prepare(`
      SELECT p.chat_id,p.character_id,${memberFace}
      FROM json_each(?) page CROSS JOIN chat_participants p ON p.chat_id=page.value AND p.controller='ai'
      CROSS JOIN characters a INDEXED BY character_profile ON a.id=p.character_id
      LEFT JOIN world_characters w ON w.world_id=? AND w.character_id=p.character_id
      ORDER BY p.chat_id,p.position,p.rowid
    `)
      .all(JSON.stringify(rows.map((row) => row.id)), worldId)
    const byChat = new Map<number, Face[]>()
    for (const row of members) {
      const id = Number(row.chat_id)
      const actors = byChat.get(id) ?? []
      actors.push({ id: String(row.character_id), name: String(row.name), avatar: stringOrNull(row.avatar) })
      byChat.set(id, actors)
    }
    return rows.map((row) => ({
      id: Number(row.id),
      revision: Number(row.revision),
      title: String(row.title),
      leaf: row.leaf === null ? null : Number(row.leaf),
      preview: stringOrNull(row.preview),
      speakerName: stringOrNull(row.speaker_name),
      updatedAt: Number(row.updated_at),
      pinned: Boolean(row.pinned),
      actors: byChat.get(Number(row.id)) ?? [],
      ...(row.group_avatar && { groupAvatar: imagePrefix + String(row.group_avatar) }),
    }))
  }

  // Locate a hit without loading every page between it and the current leaf.
  passage(chat: ChatCursor, message: number) {
    return finish(this.passageSteps(chat, message))
  }

  *passageSteps(chat: ChatCursor, message: number) {
    const row = this.db
      .prepare(`${segments}, following(id) AS (
      SELECT id FROM messages m WHERE chat_id=$chat AND id=$message AND excluded=0
        AND EXISTS(SELECT 1 FROM selected WHERE m.id BETWEEN first_id AND last_id)
      UNION ALL
      SELECT m.id FROM following f JOIN messages m ON m.chat_id=$chat AND m.parent_id=f.id
        WHERE EXISTS(SELECT 1 FROM selected WHERE m.id BETWEEN first_id AND last_id)
      LIMIT 13
    )
    SELECT count(*) AS n,max(id) AS tail FROM following`)
      .get({ chat: chat.id, world: chat.worldId, leaf: chat.leaf, message })
    if (!row?.n) throw new DomainError('MESSAGE_NOT_FOUND')
    const page = yield* this.pageSteps(chat, row.n === 13 ? Number(row.tail) : undefined, 24)
    return page.filter((m) => !m.excluded)
  }

  // The host permits one direct preset panel. Retiring an old instance after a
  // successful settings swap must never remove its replacement's projection.
  bindDisplay(sources: readonly DisplaySource[], lifetime: AbortSignal) {
    const next = metadataDisplay(sources)
    this.presentation = next
    lifetime.addEventListener(
      'abort',
      () => {
        if (this.presentation === next) this.presentation = metadataDisplay()
      },
      { once: true },
    )
  }

  display(chat: ChatCursor) {
    const rules = projections(this.db, chat, 'display')
    const presentation = this.presentation
    const revision = presentation.revision ? `${rules.revision}/${presentation.revision}` : rules.revision
    return { ...rules, revision, presentation }
  }

  page(chat: ChatCursor, before?: number, limit = chatPageSize, display = this.display(chat)) {
    return finish(this.pageSteps(chat, before, limit, display))
  }

  // 增量响应要覆盖与可见消息共享深度的隐藏行。先读一页标记，再按需加载正文。
  displayWindow(chat: ChatCursor, appended: number, depth: number) {
    if (!depth || appended + depth >= chatPageSize) return appended + depth
    const query = this.db.prepare(`${ancestors(chatPageSize)}
      SELECT m.excluded FROM path p CROSS JOIN messages m ON m.id=p.id WHERE m.chat_id=$chat`)
    let count = 0
    for (const row of query.iterate({ chat: chat.id, world: chat.worldId, leaf: chat.leaf })) {
      count++
      if (count > appended && !row.excluded && --depth === 0) break
    }
    return count
  }

  *pageSteps(chat: ChatCursor, before?: number, limit = chatPageSize, display = this.display(chat)) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new DomainError('INVALID_PAGE_SIZE')
    let leaf = chat.leaf
    if (before !== undefined) {
      const row = this.db
        .prepare(`${segments} SELECT parent_id FROM messages WHERE chat_id=$chat AND id=$before
         AND EXISTS(SELECT 1 FROM selected WHERE $before BETWEEN first_id AND last_id)`)
        .get({ chat: chat.id, world: chat.worldId, leaf: chat.leaf, before })
      if (!row) throw new DomainError('MESSAGE_NOT_FOUND')
      leaf = row.parent_id === null ? null : Number(row.parent_id)
    }
    const rows = this.db
      .prepare(`${ancestors(limit)}
      SELECT m.*,s.info,o.original,${fileSummaryColumn},${imageColumn},${display.active.length ? commandColumn : '0 AS is_command'},
        CASE WHEN m.role='assistant' THEN x.data END AS metadata,
        ${display.presentation.column} AS display_source,
        (SELECT g.ensemble FROM message_greetings g WHERE g.message_id=m.id) AS ensemble
      FROM path CROSS JOIN messages m ON m.id=path.id
        LEFT JOIN reply_steps s ON s.message_id=m.id
        LEFT JOIN message_sources o ON o.message_id=m.id
        LEFT JOIN message_metadata x ON x.message_id=m.id AND m.excluded=0 AND m.kind<>'comment'
      WHERE m.chat_id=$chat ORDER BY m.id
    `)
      .all({ chat: chat.id, world: chat.worldId, leaf, ...display.presentation.paths })
    const messages = rows.map((row): VisibleMessage => {
      const content = String(row.original ?? row.content)
      const projected = display.presentation.read(row.display_source, row.role, content)
      return {
        id: Number(row.id),
        parentId: row.parent_id === null ? null : Number(row.parent_id),
        ...(row.ensemble !== null && {
          greeting: row.ensemble || !worldRules(chat.worldId).allowBranches ? 'initial' : 'branch',
        }),
        kind: row.kind as MessageKind,
        excluded: Boolean(row.excluded),
        role: row.role === 'user' ? 'user' : 'assistant',
        speakerId: stringOrNull(row.speaker_id),
        speakerName: stringOrNull(row.speaker_name),
        content,
        ...(row.metadata !== null && { reasoning: publicReasoning(decodeMetadata(row.metadata)) }),
        ...(row.original !== null && { displayContent: String(row.content) }),
        ...(projected !== undefined && { displayContent: projected, metadataDisplay: true }),
        ...(display.presentation.revision && { displayRevision: display.revision }),
        ...attachments(row.image_ids),
        ...fileSummaries(row.file_info),
        createdAt: Number(row.created_at),
        editedAt: row.edited_at === null ? null : Number(row.edited_at),
        starred: Boolean(row.starred),
        info: row.info ? JSON.parse(String(row.info)) : null,
      }
    })
    if (!messages.length) return messages
    hydrateIllustrations(this.db, messages)
    const { revision, active, depthLimit } = display
    if (!active.length) return messages
    // Count only newer messages on this path. The exact depth no longer matters beyond the last rule boundary.
    let offset = 0
    if (depthLimit && before !== undefined) {
      const row = this.db
        .prepare(`${segments} SELECT count(*) AS n FROM (
        SELECT 1 FROM selected s CROSS JOIN messages m ON m.chat_id=$chat AND m.excluded=0
        AND m.id BETWEEN max(s.first_id,$before) AND s.last_id LIMIT $cap)`)
        .get({ chat: chat.id, world: chat.worldId, leaf: chat.leaf, before, cap: depthLimit })
      offset = Number(row!.n)
    }
    const project = createProjection(active, chatMacros(this.db, chat).regex, true)
    let depth = messages.reduce((n, m) => n + Number(!m.excluded), offset)
    const lines: Line[] = []
    messages.forEach((m, i) => {
      if (!m.excluded) depth--
      m.displayRevision = revision
      if (depth < depthLimit) m.displayDepth = depth
      const speakerId = m.speakerId
      lines.push({
        role: textSource(m.role, !!rows[i]!.is_command),
        text: m.displayContent ?? m.content,
        depth,
        speakerId,
        edited: m.editedAt !== null,
      })
      if (m.reasoning) lines.push({ role: 'reasoning', ...m.reasoning, depth, speakerId })
    })
    const projected = yield* project(lines)
    let index = 0
    for (const message of messages) {
      const body = projected[index++]!
      const reasoning = message.reasoning && projected[index++]!
      const error = body.error ?? reasoning?.error
      if (error) {
        message.displayError = new DomainError(error.code).key
        message.displayRule = error
      } else {
        message.displayContent = body.text !== message.content ? body.text : undefined
        if (message.reasoning && reasoning && reasoning.text !== message.reasoning.text)
          message.reasoning.display = reasoning.text
      }
    }
    return messages
  }

  illustration(chat: ChatCursor, id: number, urls: string[], append: boolean) {
    this.actionMessage(chat, id)
    const result = setIllustrations(this.db, id, urls, append)
    this.decorations++
    return result
  }

  removeIllustration(chat: ChatCursor, id: number, url: string) {
    this.actionMessage(chat, id)
    const result = removeIllustration(this.db, id, url)
    this.decorations++
    return result
  }

  // Reject message IDs from other branches, excluded messages and private comments before invoking menu actions.
  actionMessage(chat: ChatCursor, id: number) {
    const row = this.db
      .prepare(
        `${segments} SELECT role,kind,content,speaker_name,speaker_id,${imageColumn} FROM messages m WHERE chat_id=$chat AND id=$id AND excluded=0 AND kind<>'comment' AND EXISTS(SELECT 1 FROM selected WHERE $id BETWEEN first_id AND last_id)`,
      )
      .get({ chat: chat.id, world: chat.worldId, leaf: chat.leaf, id })
    if (!row) throw new DomainError('MESSAGE_NOT_FOUND')
    return {
      id,
      role: row.role as VisibleMessage['role'],
      kind: row.kind as MessageKind,
      content: String(row.content),
      ...attachments(row.image_ids),
      speakerName: stringOrNull(row.speaker_name),
      speakerId: stringOrNull(row.speaker_id),
    }
  }

  // A lazy view of the actual prompt branch, including a retry's earlier parent.
  // Only read completed generated dialogue. Never open transcripts or hidden model data.
  replies(chat: ChatCursor) {
    const { id, revision, leaf } = chat
    return Object.freeze({
      revision,
      leaf,
      scan: (marker: string, after?: number) => {
        if (!marker || marker.length > 128) throw new DomainError('PLUGIN_DATA_INVALID')
        const ranges = branchRanges(this.db, chat)
        const incremental = after !== undefined && ranges.some((r) => after >= r.first && after <= r.last)
        const since = incremental ? after : 0
        const rows: { id: number; text: string }[] = []
        const select = this.db.prepare(`SELECT m.id,m.content FROM messages m
          CROSS JOIN reply_steps s ON s.message_id=m.id
          WHERE m.chat_id=? AND m.id BETWEEN ? AND ? AND m.role='assistant' AND m.kind='dialogue'
          AND m.excluded=0 AND instr(lower(m.content),lower(?))>0 AND s.info IS NOT NULL
          AND json_extract(s.info,'$.truncated')=0 ORDER BY m.id`)
        let remaining = 4 * 1024 * 1024
        for (const { first, last } of ranges) {
          if (last <= since) continue
          for (const row of select.iterate(id, Math.max(first, since + 1), last, marker)) {
            const text = String(row.content)
            remaining -= text.length
            if (remaining < 0 || rows.length >= 2048) throw new DomainError('PLUGIN_HISTORY_LIMIT')
            rows.push({ id: Number(row.id), text })
          }
        }
        return { incremental, rows }
      },
    })
  }

  // 对较早的消息只提供位置与公开角色。隐藏楼层只能占位，不提供作者或正文。
  *earlierRows(chat: ChatCursor, before: number, count: number) {
    if (count > historyOutlineLimit) throw new DomainError('PLUGIN_HISTORY_LIMIT')
    const read =
      this.db.prepare(`SELECT id,CASE WHEN excluded=0 THEN role END AS role FROM messages WHERE chat_id=? AND id BETWEEN ? AND ?
      AND kind<>'comment' ORDER BY id`)
    let seen = 0
    for (const { first, last } of branchRanges(this.db, chat)) {
      if (first >= before) break
      for (const row of read.iterate(chat.id, first, Math.min(last, before - 1))) {
        if (++seen > count) throw new Conflict('CHAT_REVISION_CONFLICT')
        yield { id: Number(row.id), role: row.role === null ? 'h' : row.role === 'user' ? 'u' : 'a' }
      }
    }
    if (seen !== count) throw new Conflict('CHAT_REVISION_CONFLICT')
  }

  // Verify all anchors in one segment walk. Never read bodies or attachments from inaccessible rows.
  publicAnchors(chat: ChatCursor, ids: number[]) {
    const rows = this.db
      .prepare(`${segments}
      SELECT m.id,m.parent_id FROM json_each($ids) j CROSS JOIN messages m
      WHERE m.id=j.value AND m.chat_id=$chat AND m.kind<>'comment' AND m.excluded=0
        AND EXISTS (SELECT 1 FROM selected WHERE m.id BETWEEN first_id AND last_id)`)
      .all({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, ids: JSON.stringify(ids) })
    if (rows.length !== ids.length) throw new DomainError('MESSAGE_NOT_FOUND')
    return rows
  }

  publicPrefix(chat: ChatCursor, anchor: number, before = false) {
    const row = this.publicAnchors(chat, [anchor])[0]!
    const leaf = before ? (row.parent_id === null ? null : Number(row.parent_id)) : anchor
    return { ...chat, leaf }
  }

  // Hidden lines still occupy a floor. Private comments do not.
  pluginHistory(
    chat: ChatCursor,
    limit: number,
    anchor?: number,
    options: { before?: boolean; swipes?: boolean } = {},
  ) {
    if (anchor !== undefined) chat = this.publicPrefix(chat, anchor, options.before)
    const list: PublicMessage[] = []
    const ranges = branchRanges(this.db, chat)
    const count = this.db.prepare(
      "SELECT count(*) AS n FROM messages WHERE chat_id=? AND id BETWEEN ? AND ? AND kind<>'comment'",
    )
    const read = this.db.prepare(
      `SELECT m.id,m.role,m.kind,m.speaker_name,m.created_at,${publicContent('m')},
        CASE WHEN m.role='assistant' AND m.kind IN ('dialogue','character')
          THEN (SELECT count(*) FROM messages s WHERE ${sibling} AND s.id<m.id) END AS swipe
        FROM messages m WHERE m.chat_id=? AND m.id BETWEEN ? AND ? AND m.excluded=0 AND m.kind<>'comment'
        ORDER BY m.id DESC LIMIT ?`,
    )
    let total = 0
    const take = publicWindow()
    let full = false
    for (const range of ranges.reverse()) {
      let end = range.last
      if (!full) {
        for (const row of read.iterate(chat.id, range.first, range.last, limit - list.length + 1)) {
          const payload = list.length < limit && take(row)
          if (!payload) {
            full = true
            break
          }
          const { text, extra } = payload
          const id = Number(row.id)
          if (end > id) total += Number(count.get(chat.id, id + 1, end)!.n)
          end = id - 1
          list.push({
            index: total++,
            ...(extra && { extra }),
            id,
            timestamp: Number(row.created_at),
            role: String(row.role),
            name: stringOrNull(row.speaker_name),
            text,
            ...(row.kind === 'narrator' && { system: true as const }),
            ...(row.swipe !== null && { swipe: Number(row.swipe) }),
          })
        }
      }
      if (end >= range.first) total += Number(count.get(chat.id, range.first, end)!.n)
    }
    if (options.swipes) this.populateSwipes(list)
    list.reverse()
    for (const item of list) item.index = total - item.index - 1
    if (full && !list.length) throw new DomainError('PLUGIN_HISTORY_LIMIT')
    const start = full ? list[0]!.index : 0
    return { total, start, messages: list }
  }

  private populateSwipes(rows: PublicMessage[]) {
    const selected = new Map(rows.filter((m) => m.swipe !== undefined).map((m) => [m.id, m]))
    if (!selected.size) return
    // Stream a single indexed join. An oversized set fails explicitly instead of renumbering swipes.
    const scan = this.db.prepare(`SELECT m.id,${publicContent('s')} FROM messages m CROSS JOIN messages s
      WHERE m.id IN (SELECT value FROM json_each(?)) AND ${sibling} AND s.id<>m.id ORDER BY m.id,s.id`)
    const take = publicWindow()
    let count = 0
    for (const row of scan.iterate(JSON.stringify([...selected.keys()]))) {
      const message = selected.get(Number(row.id))!
      const payload = take(row)
      if (!payload || ++count > 4096) throw new DomainError('PLUGIN_HISTORY_LIMIT')
      message.swipes ??= []
      message.swipes.push(payload.text)
      message.swipeExtras ??= []
      message.swipeExtras.push(payload.extra ?? {})
    }
    for (const row of selected.values()) {
      row.swipes?.splice(row.swipe!, 0, row.text)
      row.swipeExtras?.splice(row.swipe!, 0, row.extra ?? {})
    }
  }

  publicSwipe(chat: ChatCursor, id: number, index: number) {
    this.publicAnchors(chat, [id])
    const row = this.db
      .prepare(`SELECT s.id FROM messages m CROSS JOIN messages s
        WHERE m.id=? AND m.role='assistant' AND m.kind IN ('dialogue','character') AND ${sibling}
        ORDER BY s.id LIMIT 1 OFFSET ?`)
      .get(id, index)
    if (!row) throw new DomainError('INVALID_CHAT_REPLY')
    return Number(row.id)
  }

  visible(chat: ChatCursor, includeSwipes = false) {
    return this.exportRows(chat, { swipes: includeSwipes })
  }

  *exportRows(chat: ChatCursor, { swipes = false, excluded = false, metadata = false, galleries = false } = {}) {
    // Stream each segment in primary key order so the first page never waits for a full path sort.
    const statement =
      this.db.prepare(`SELECT m.id,m.content,m.role,m.kind,m.excluded,m.speaker_name,m.created_at,o.original,${imageColumn},
      ${metadata ? '(SELECT data FROM message_metadata x WHERE x.message_id=m.id)' : 'NULL'} AS metadata,
      ${swipes ? swipeColumn(metadata) : 'NULL'} AS swipes FROM messages m LEFT JOIN message_sources o ON o.message_id=m.id
      WHERE m.chat_id=? AND m.id BETWEEN ? AND ? AND m.kind<>'comment' ${excluded ? '' : 'AND m.excluded=0'} ORDER BY m.id`)
    const page: ExportFloor[] = []
    let chars = 0
    for (const { first, last } of branchRanges(this.db, chat)) {
      for (const row of statement.iterate(chat.id, first, last)) {
        const choices: ExportSwipe[] | undefined = typeof row.swipes === 'string' ? JSON.parse(row.swipes) : undefined
        page.push({ id: Number(row.id), row, choices })
        if (!galleries) {
          yield* exportPage(this.db, page, false)
          continue
        }
        chars +=
          String(row.content).length +
          String(row.original ?? '').length +
          String(row.metadata ?? '').length +
          String(row.swipes ?? '').length
        if (page.length >= 64 || chars >= 65536) {
          yield* exportPage(this.db, page, true)
          chars = 0
        }
      }
    }
    if (page.length) yield* exportPage(this.db, page, true)
  }

  searchWorld(worldId: number, query: ChatSearch, signal?: AbortSignal) {
    return searchWorld(this.db, worldId, query, signal)
  }

  search(chat: ChatCursor, text: string, starred: boolean) {
    return Array.from(messageSearch(this.db, starred)(chat, text)).flat()
  }

  async searchAsync(chat: ChatCursor, text: string, starred: boolean, signal: AbortSignal) {
    signal.throwIfAborted()
    const found = []
    let start = performance.now()
    for (const rows of messageSearch(this.db, starred)(chat, text)) {
      found.push(...rows)
      if (performance.now() - start < 4) continue
      await yieldToServer()
      signal.throwIfAborted()
      const live = this.db.prepare('SELECT revision FROM chats WHERE id=? AND world_id=?').get(chat.id, chat.worldId)
      if (live?.revision !== chat.revision) throw new Conflict('CHAT_REVISION_CONFLICT')
      start = performance.now()
    }
    return found
  }

  setStar(chat: ChatCursor, id: number, starred: boolean) {
    const result = this.db
      .prepare(`UPDATE messages SET starred=$starred WHERE chat_id=$chat AND id=$id AND starred<>$starred
      AND EXISTS(SELECT 1 FROM chats WHERE id=$chat AND world_id=$world)`)
      .run({ starred: Number(starred), chat: chat.id, id, world: chat.worldId })
    if (!result.changes) {
      // A repeated request is a no-op; missing or cross-world messages still fail.
      const exists = this.db
        .prepare(`SELECT 1 FROM messages m JOIN chats c ON c.id=m.chat_id
        WHERE c.world_id=? AND c.id=? AND m.id=?`)
        .get(chat.worldId, chat.id, id)
      if (!exists) throw new DomainError('MESSAGE_NOT_FOUND')
      return
    }
    this.decorations++
    this.hooks?.emit('message.starred', { worldId: chat.worldId, chatId: chat.id, messageId: id, starred })
  }
}
