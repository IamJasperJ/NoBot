import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

async function install(root) {
  const dir = join(root, 'sketch')
  await mkdir(dir)
  const input = {
    images: true,
    label: 'Prompt',
    submit: 'Draw',
    avatars: true,
    overrides: ['steps', 'cfg', 'seed', 'style'],
  }
  const manifest = {
    apiVersion: 1,
    id: 'sketch',
    name: 'Sketch',
    version: '1',
    settings: [
      { key: 'steps', label: 'Steps', type: 'number', default: 12, integer: true },
      { key: 'cfg', label: 'CFG', type: 'number', default: 2 },
      { key: 'seed', label: 'Seed', type: 'number', default: 0 },
      { key: 'style', label: 'Style', type: 'text', default: 'plain' },
      { key: 'review', label: 'Review', type: 'boolean', default: false },
    ],
    settingsUI: {
      sections: [
        {
          id: 'sampling',
          label: 'Sampling',
          collapsible: true,
          items: [{ field: 'steps' }, { field: 'cfg' }, { field: 'seed' }],
        },
        { id: 'art', label: 'Art', collapsible: true, items: [{ field: 'style' }] },
      ],
    },
    actions: [{ id: 'paint', label: 'Paint', placement: 'chat', input }],
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(dir, 'index.mjs'),
    `export function activate({ action, imageInput, config, saveImage }) {
      imageInput('paint', ({ repeat, retry, edited, value, overrides }) => {
        if (repeat && edited) throw new Error('Ambiguous intent')
        if (retry && !edited) throw new Error('Expected confirmation')
        if (value === 'missing') return { error: 'Choose a workflow before rendering.' }
        if (!repeat) return { value }
        return { value, review: config.review, overrides: { ...overrides, seed: -1 } }
      })
      action('paint', ({ overrides }) => {
        const { steps, cfg, seed, style } = { ...config, ...overrides }
        const image = saveImage('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==')
        return { text: JSON.stringify({ steps, cfg, seed, style }), images: [image] }
      })
    }`,
  )
}

async function open(t, values) {
  const { page, base, post } = await fixture(t, undefined, install)
  await post('/plugins/sketch', { revision: 0, enabled: true, values }, 'PUT')
  const actor = await post('/characters', { name: 'Guide', greeting: 'A village' })
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.goto(base)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  await button('添加图片').click()
  await button('自定义提示词').click()
  const dialog = page.getByRole('dialog')
  const task = page.locator('#chat .image-task')
  const prompt = dialog.getByLabel('Prompt')
  const draw = button('Draw', dialog)
  await prompt.fill('original')
  async function submit(trigger = draw) {
    const accepted = page.waitForResponse('**/plugin-actions/sketch/paint/images')
    await trigger.click()
    const response = await accepted
    assert.equal(response.status(), 202)
    await dialog.waitFor({ state: 'hidden' })
    return { body: response.request().postDataJSON(), job: await response.json() }
  }
  async function result(count) {
    if (count === 1) await task.locator('img').waitFor()
    else await task.getByText(`${count} / ${count}`, { exact: true }).waitFor()
    const feed = await post(`/worlds/1/chats/${chat.id}/generated-images`, undefined, 'GET')
    assert.equal(feed.tasks.length, 0)
    const { index, rounds } = feed.images[0]
    assert.equal(index, count - 1)
    return JSON.parse(rounds[index].result.text)
  }
  return { page, button, dialog, task, prompt, draw, submit, result }
}

test('Both redraw controls repeat the selected round exactly once, while edited reuse keeps its seed', async (t) => {
  const { button, dialog, task, prompt, submit, result } = await open(t, { seed: 4242, review: true })
  const { job } = await submit()
  assert.equal((await result(1)).seed, 4242)
  async function redraw(trigger, count) {
    const repeat = await submit(trigger)
    assert.equal(repeat.body.id, job.id)
    assert.equal(repeat.body.repeat, true)
    assert.equal(repeat.body.edited, undefined)
    assert.equal(repeat.body.input, 'original')
    assert.equal(repeat.body.overrides?.seed, undefined)
    await task.getByRole('button', { name: /确认提示词/ }).click()
    assert.ok(await button('再来一张', dialog).isDisabled())
    const { body } = await submit()
    assert.equal(body.retryTicket, repeat.job.ticket)
    assert.equal(body.edited, true)
    assert.equal(body.repeat, undefined)
    assert.equal((await result(count)).seed, -1)
  }
  await redraw(button('再来一张', task), 2)
  await button('编辑提示词', task).click()
  await button('上一轮', dialog).click()
  await prompt.fill('unsent draft')
  await redraw(button('再来一张', dialog), 3)
  await button('编辑提示词', task).click()
  await button('查看生成记录 1', dialog).click()
  await button('复用本轮参数', dialog).click()
  await prompt.fill('revised')
  const { body } = await submit()
  assert.equal(body.edited, true)
  assert.equal(body.repeat, undefined)
  assert.equal(body.input, 'revised')
  assert.equal((await result(4)).seed, 4242)
})

test('Restoring a request group inherits all saved values while preserving unrelated overrides', async (t) => {
  const { button, dialog, submit, result, draw } = await open(t, { steps: 32, cfg: 5, seed: 456 })
  await dialog.getByText('仅调整本次参数').click()
  const sampling = dialog.locator('section.plugin-section').filter({ hasText: 'Sampling' })
  await sampling.getByLabel('Steps').fill('14.5')
  assert.equal(await draw.isDisabled(), true)
  await sampling.getByRole('alert').filter({ hasText: '整数' }).waitFor()
  await sampling.getByLabel('Steps').fill('27')
  await sampling.getByLabel('CFG').fill('5.1')
  await sampling.getByLabel('Seed').fill('444')
  await dialog.getByLabel('Style').fill('charcoal')
  assert.equal(await draw.isEnabled(), true)
  await button('还原本组', sampling).click()
  assert.equal(await sampling.getByLabel('Steps').inputValue(), '32')
  assert.equal(await sampling.getByLabel('CFG').inputValue(), '5')
  assert.equal(await sampling.getByLabel('Seed').inputValue(), '456')
  assert.deepEqual((await submit()).body.overrides, { style: 'charcoal' })
  assert.deepEqual(await result(1), { steps: 32, cfg: 5, seed: 456, style: 'charcoal' })
})

test('Historical avatars require fresh consent before an editor repeat', async (t) => {
  const { button, dialog, task, submit, result } = await open(t, { seed: 4242 })
  const consent = dialog.getByLabel('本次允许使用模板引用的角色与玩家头像')
  await consent.check()
  await submit()
  await result(1)
  assert.equal(await button('再来一张', task).count(), 0)
  await button('编辑提示词', task).click()
  const repeat = button('再来一张', dialog)
  await repeat.click()
  await dialog.getByText('请先复用本轮参数，再勾选本次头像授权。').waitFor()
  await button('复用本轮参数', dialog).click()
  assert.equal(await consent.isChecked(), false)
  await consent.check()
  const { body } = await submit(repeat)
  assert.equal(body.avatars, true)
  assert.equal(body.repeat, true)
  assert.equal((await result(2)).seed, -1)
})

test('A preparation rejection stays on the placeholder and the corrected retry reuses its ticket', async (t) => {
  const { button, task, prompt, submit, result } = await open(t, { seed: 4242 })
  await prompt.fill('missing')
  const { job } = await submit()
  await task.getByRole('alert').filter({ hasText: 'Choose a workflow before rendering.' }).waitFor()
  assert.equal(await task.locator('img').count(), 0)
  await button('编辑提示词', task).click()
  await prompt.fill('revised')
  const { body } = await submit()
  assert.equal(body.retryTicket, job.ticket)
  assert.equal(body.repeat, undefined)
  assert.equal((await result(1)).seed, 4242)
})
