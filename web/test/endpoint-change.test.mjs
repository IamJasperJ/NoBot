import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

test('New destinations clear private connection inputs without resetting the URL editor', async (t) => {
  const { page, base } = await fixture(t)
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '连接与模型' }).click()
  const panel = page.locator('aside.left')
  await panel.getByRole('button', { name: '新建连接', exact: true }).click()
  const url = panel.getByLabel('服务地址')
  const key = panel.getByLabel('API 密钥', { exact: true })
  const headers = panel.locator('textarea[name=headers]')
  const body = panel.locator('textarea[name=body]')
  const omit = panel.locator('input[name=omit]')
  await panel.getByText('自定义请求', { exact: true }).click()
  await url.fill('http://127.0.0.1:3023/v1')
  for (const n of [1, 2]) {
    await key.fill('private-value')
    await headers.fill('{"X-Token":"hidden"}')
    await body.fill('{"min_p":0.15}')
    await omit.fill('stream_options')
    await url.fill(`http://127.0.0.1:3023/v1/chat/completions`)
    assert.equal(await headers.inputValue(), '{"X-Token":"hidden"}')
    await url.fill(`http://127.0.0.1:3023/prefix-${n}/`)
    await url.pressSequentially('v1')
    assert.equal(await url.inputValue(), `http://127.0.0.1:3023/prefix-${n}/v1`)
    for (const field of [key, headers, body, omit]) assert.equal(await field.inputValue(), '')
    await panel.getByText('地址已变更，请重新核对密钥、请求头和自定义字段。').waitFor()
    assert.equal(await panel.getByRole('button', { name: '保存并拉取模型' }).isDisabled(), true)
    await url.fill('http://127.0.0.1:3023/v1')
  }
})
