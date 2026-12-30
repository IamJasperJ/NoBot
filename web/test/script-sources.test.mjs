import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { fixture } from './fixture.mjs'

test('A card action is inert until trusted, and disabling its source removes the panel across reloads', async (t) => {
  const { page, post, base } = await fixture(t)
  const script = {
    type: 'script',
    id: 'test-card',
    name: 'Inventory',
    enabled: true,
    data: { count: 4 },
    button: {
      enabled: true,
      buttons: [
        { name: 'Check', visible: true },
        { name: 'Hidden', visible: false },
      ],
    },
    content: `
 const owner=NoBot.script
 eventOn(owner.buttonEvent('Check'),()=>{
    document.body.dataset.value=owner.id+' '+owner.data.count
 })`,
  }
  const actor = await post('/characters', { name: 'Guide', extensions: { tavern_helper: { scripts: [script] } } })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: { model: 'compatible/test' } })
  await post('/plugins/nobot.scripts', { enabled: true, revision: 0, values: {} }, 'PUT')
  await page.goto(base)
  const plugins = page.getByRole('button', { name: '插件', exact: true })
  const sources = page.locator('.script-sources')
  const trust = sources.getByRole('checkbox', { name: '允许运行' })
  const panel = page.locator('iframe[title="NoBot Scripts"]')
  const frame = panel.contentFrame()
  await plugins.click()
  await sources.locator('summary').click()
  await sources.getByText('Inventory').waitFor()
  assert.equal(await panel.count(), 0)
  await trust.click()
  await answer(page, /信任此来源/, '取消')
  assert.equal(await panel.count(), 0)
  await trust.click()
  await answer(page, /信任此来源/, '信任并运行')
  await frame.locator('[data-script-actions]').waitFor({ state: 'attached' })
  await plugins.click()
  await frame.locator('[data-script-actions] summary').click()
  await frame.getByRole('button', { name: 'Check' }).click()
  assert.equal(await frame.locator('body').getAttribute('data-value'), 'test-card 4')
  assert.equal(await frame.getByText('Hidden').count(), 0)
  await page.reload()
  await frame.locator('[data-script-actions]').waitFor({ state: 'attached' })
  await plugins.click()
  await sources.locator('summary').click()
  await trust.click()
  await panel.waitFor({ state: 'detached' })
  await page.reload()
  await plugins.click()
  await sources.locator('summary').click()
  await trust.waitFor()
  assert.equal(await trust.isChecked(), false)
  assert.equal(await panel.count(), 0)
})
