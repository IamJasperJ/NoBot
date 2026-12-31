import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

async function install(root) {
  const dir = join(root, 'documents')
  await mkdir(dir)
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'documents',
      version: '1',
      name: 'Documents',
      settings: [
        { key: 'file', type: 'text', label: 'File', default: 'active.txt' },
        { key: 'count', type: 'number', label: 'Count', default: 1 },
        { key: 'token', type: 'secret', label: 'Token' },
      ],
      resources: { document: 'file', file: { extension: '.txt', label: 'File' } },
    }),
  )
  await writeFile(
    join(dir, 'index.mjs'),
    `export function activate({resource}) {
      resource(({op}) => {
        if (op === 'list') return {names:['active.txt']}
        if (op === 'read') return {text:'Contents',version:'v1'}
        return {message:'Document saved'}
      })
    }`,
  )
}

async function openEditor(t) {
  const { page, base, post } = await fixture(t, undefined, install)
  await post('/plugins/documents', { enabled: true, revision: 0, values: {} }, 'PUT')
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '插件', exact: true }).click()
  const form = page.getByRole('form', { name: 'Documents' })
  const button = (name) => form.getByRole('button', { name, exact: true })
  const file = form.getByRole('combobox', { name: 'File' })
  const count = form.getByRole('spinbutton', { name: 'Count' })
  async function saveCopy() {
    await button('编辑当前文件').click()
    await form.getByLabel('文件名').fill('copy.txt')
    assert.equal(await button('仅重命名').isDisabled(), true)
    assert.equal(await button('删除文件').isDisabled(), true)
    const arrived = Promise.withResolvers()
    const release = Promise.withResolvers()
    await page.route('**/plugins/documents/resources', async (route) => {
      if (route.request().postDataJSON().op !== 'write') return route.continue()
      const response = await route.fetch()
      arrived.resolve()
      await release.promise
      await route.fulfill({ response })
    })
    await button('另存为新文件').click()
    await arrived.promise
    return async () => {
      release.resolve()
      await form.getByText('Document saved').waitFor()
    }
  }
  return { post, form, button, file, count, saveCopy }
}

test('A late file selection merges into the latest settings without dropping credentials or the enabled flag', async (t) => {
  const { post, form, button, file, count, saveCopy } = await openEditor(t)
  const finish = await saveCopy()
  await count.fill('72')
  await form.getByLabel('Token').fill('draft-secret')
  await form.getByLabel('启用插件').uncheck()
  assert.equal(await button('保存修改').isDisabled(), true)
  await finish()
  assert.equal(await count.inputValue(), '72')
  assert.equal(await form.getByLabel('Token').inputValue(), 'draft-secret')
  assert.equal(await form.getByLabel('启用插件').isChecked(), false)
  assert.equal(await file.inputValue(), 'copy.txt')
  await button('保存修改').click()
  await form.getByText('已停用 · 未运行').waitFor()
  const [saved] = await post('/plugins', undefined, 'GET')
  assert.deepEqual(saved.values, { count: 72, file: 'copy.txt' })
  assert.deepEqual(saved.secrets, ['token'])
})

test('A completed file operation cannot undo a later manual selection, even if the original value was restored', async (t) => {
  const { file, saveCopy } = await openEditor(t)
  const finish = await saveCopy()
  await file.fill('other.txt')
  await file.fill('active.txt')
  await finish()
  assert.equal(await file.inputValue(), 'active.txt')
})

test('Cancelling settings invalidates pending patches without losing edits in a new session', async (t) => {
  const { button, file, count, saveCopy } = await openEditor(t)
  const finish = await saveCopy()
  await count.fill('15')
  await button('取消').click()
  await count.fill('22')
  await finish()
  assert.equal(await count.inputValue(), '22')
  assert.equal(await file.inputValue(), 'active.txt')
})
