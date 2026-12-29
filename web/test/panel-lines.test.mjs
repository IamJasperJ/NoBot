import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

test('Generation controls align without overflowing or shifting the chat in either theme', async (t) => {
  const { page, base, post } = await fixture(t)
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const actor = await post('/characters', { name: 'Mia', greeting: 'Welcome back' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.goto(base)
  const chat = page.locator('#chat')
  await chat.getByText('Welcome back').waitFor()
  const nav = (name) => page.getByRole('navigation').getByRole('button', { name, exact: true }).click()
  const panel = page.getByRole('complementary', { name: '生成设置' })
  const field = (name) => panel.getByRole('spinbutton', { name, exact: true })
  const slider = (name) => panel.getByRole('slider', { name, exact: true })
  const advanced = panel.getByText('高级采样', { exact: true })
  for (const theme of ['dark', 'light']) {
    await nav('用户设置')
    await page.getByRole('combobox', { name: '主题', exact: true }).selectOption(theme)
    await nav('用户设置')
    for (const width of [1440, 360]) {
      await page.setViewportSize({ width, height: 780 })
      await page.locator(`.workspace[data-mode="${width === 360 ? 'mobile' : 'wide'}"]`).waitFor()
      const before = await chat.boundingBox()
      await nav('生成设置')
      await advanced.click()
      await field('重复惩罚').waitFor()
      assert.equal(await panel.evaluate((el) => getComputedStyle(el).colorScheme), theme)
      assert.ok(await panel.locator('.panel-body').evaluate((el) => el.scrollWidth <= el.clientWidth))
      for (const name of ['温度', 'Top P', '重复惩罚']) {
        const label = await panel.getByText(name, { exact: true }).boundingBox()
        const bar = await slider(name).boundingBox()
        const value = await field(name).boundingBox()
        const center = bar.y + bar.height / 2
        assert.ok(label.x + label.width <= bar.x && bar.x + bar.width <= value.x, name)
        assert.ok(
          [label, value].every((box) => box.y <= center && center <= box.y + box.height),
          name,
        )
      }
      const next = width === 360 ? '1.25' : '1.75'
      await field('温度').fill(next)
      assert.equal(await slider('温度').inputValue(), next)
      await advanced.click()
      await field('重复惩罚').waitFor({ state: 'hidden' })
      if (width === 1440) assert.deepEqual(await chat.boundingBox(), before)
      await nav('生成设置')
      await chat.waitFor()
      assert.deepEqual(await chat.boundingBox(), before)
    }
  }
})
