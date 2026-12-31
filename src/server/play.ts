import type { Hono } from 'hono'
import { z } from 'zod'
import { savedPrompts } from '../chats/metadata.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { parseCommand } from '../play/commands.ts'
import { promptList } from '../play/injection-exchange.ts'
import { executeProgram } from '../play/program.ts'
import { checkpointName, lineText, manualLine, summaryText } from '../play/schema.ts'
import { cursor, id, input, key, rev, type Services, uuid } from './input.ts'

export function playRoutes(app: Hono, services: Services) {
  const { store } = services
  const { play } = store
  const root = '/api/worlds/:world/chats/:chat'
  const prompts = `${root}/injections`
  app.get(prompts, (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json(promptList(store, cursor(c, services)))
  })
  app.put(prompts, async (c) => {
    const data = await input(
      c,
      z.strictObject({ revision: rev, active: savedPrompts, discard: z.array(z.string().max(1024)).max(256) }),
    )
    return c.json(store.metadata.replacePrompts(cursor(c, services, data.revision), data.active, data.discard))
  })
  const opening = `${root}/messages/:id/opening`
  app.get(opening, (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json(store.greetingOptions(cursor(c, services), id.parse(Number(c.req.param('id')))))
  })
  app.post(opening, async (c) => {
    const { revision, index, source } = await input(
      c,
      z.strictObject({ revision: rev, index: rev, source: z.string().regex(/^[a-f0-9]{64}$/) }),
    )
    return c.json(
      store.chooseGreeting(cursor(c, services, revision), index, undefined, {
        anchor: id.parse(Number(c.req.param('id'))),
        source,
      }),
    )
  })
  app.get(`${root}/greetings`, (c) =>
    c.json(store.greetings(cursor(c, services), key.optional().parse(c.req.query('target')))),
  )
  app.post(`${root}/greetings`, async (c) => {
    const data = await input(c, z.strictObject({ revision: rev, index: rev, target: key.optional() }))
    return c.json(store.chooseGreeting(cursor(c, services, data.revision), data.index, data.target))
  })
  const moves = `${root}/checkpoints`
  app.get(`${root}/summary`, (c) => {
    const chat = cursor(c, services)
    const revision = c.req.query('revision')
    if (revision !== undefined && chat.revision !== rev.parse(Number(revision)))
      throw new Conflict('CHAT_REVISION_CONFLICT')
    c.header('Cache-Control', 'no-store')
    return c.json(play.summary(chat))
  })
  app.put(`${root}/summary`, async (c) => {
    const data = await input(c, z.strictObject({ revision: rev, text: summaryText }))
    return c.json(play.saveSummary(cursor(c, services, data.revision), data.text))
  })
  const checkpoint = z.strictObject({ revision: rev, name: checkpointName, messageId: id.optional() })
  app.get(moves, (c) => c.json(play.checkpoints(cursor(c, services))))
  app.post(moves, async (c) => {
    const data = await input(c, checkpoint)
    return c.json(play.mark(cursor(c, services, data.revision), data.name, data.messageId), 201)
  })
  app.put(`${moves}/:id`, async (c) => {
    const data = await input(c, checkpoint)
    return c.json(play.mark(cursor(c, services, data.revision), data.name, data.messageId, uuid(c)))
  })
  app.post(`${moves}/:id/open`, async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: rev }))
    return c.json(play.open(cursor(c, services, revision), uuid(c)))
  })
  app.delete(`${moves}/:id`, async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: rev }))
    return c.json(play.forget(cursor(c, services, revision), uuid(c)))
  })
  app.post(`${root}/messages`, async (c) => {
    const { revision, line } = await input(c, z.strictObject({ revision: rev, line: manualLine }))
    return c.json(play.append(cursor(c, services, revision), line), 201)
  })
  app.get(`${root}/commands`, (c) => {
    const chat = cursor(c, services)
    const target = { worldId: chat.worldId, chatId: chat.id }
    const programs = store.hooks.snapshot().matching('program', target)
    return c.json(programs.map(({ id, example }) => ({ name: id!, example })))
  })
  app.post(`${root}/commands`, async (c) => {
    const data = await input(
      c,
      z.union([
        z.strictObject({ revision: rev, command: lineText }),
        z.strictObject({
          revision: rev,
          quickReply: z.string().min(1).max(64),
          input: z.string().max(40000).optional(),
        }),
      ]),
    )
    const chat = cursor(c, services, data.revision)
    const template =
      'command' in data
        ? data.command
        : store.options(chat).quickReplies.find((item) => item.label === data.quickReply)?.text
    if (!template) throw new DomainError('QUICK_REPLY_NOT_FOUND')
    const command = parseCommand(store, chat, template, 'input' in data ? data.input : undefined)
    const action = command.type === 'program' ? executeProgram(store, chat, command, command.input) : command
    switch (action.type) {
      case 'line':
        return c.json(play.append(chat, action.line, true), 201)
      case 'variable':
        return c.json({ cursor: store.variables.update(chat, action.change) })
      case 'checkpoint':
        return c.json(play.mark(chat, action.name), 201)
      case 'visibility':
        return c.json({ cursor: play.visibility(chat, action.target, action.excluded) })
      case 'completed':
        c.header('Cache-Control', 'no-store')
        return c.json(action)
      case 'run':
        // Only POST /runs starts generation, after the client has prepared its script context.
        c.header('Cache-Control', 'no-store')
        return c.json({ ...action, chatId: chat.id, worldId: chat.worldId, revision: chat.revision })
    }
  })
}
