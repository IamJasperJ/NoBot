import assert from 'node:assert/strict'
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { accountsFixture, storage } from './accounts-fixture.ts'

function install(root: string, id: string, source: string) {
  const path = join(root, 'extensions', id)
  mkdirSync(path, { recursive: true })
  const manifest = {
    apiVersion: 1,
    id,
    name: id,
    version: '1',
    settings: [
      { key: 'file', type: 'text', label: 'Document', default: '' },
      { key: 'key', type: 'secret', label: 'Secret' },
    ],
    resources: { document: 'file', inspect: 'Inspect' },
  }
  writeFileSync(join(path, 'manifest.json'), JSON.stringify(manifest))
  writeFileSync(join(path, 'index.mjs'), source)
  return path
}

const source = `
let count=0
export function activate({files,resource,secret}){
  resource(async (input,signal)=>{
    if(input.op==='inspect')return {text:JSON.stringify([++count,typeof process,typeof require,typeof fetch,!!secret('key')])}
    return files(input,signal)
  })
}
`
const enable = { enabled: true, revision: 0, values: {} }

test('QuickJS isolates globals, files and secrets between accounts and plugin installations', async (t) => {
  const root = storage(t)
  const dir = install(root, 'journal', source)
  install(root, 'another', source)
  const { admin, member, service } = await accountsFixture(t, root)
  try {
    const path = '/plugins/journal'
    const files = `${path}/resources`
    await admin.api(path, 'PUT', { ...enable, secrets: { key: 'only-the-first' } })
    const unconfigured = await member.api('/plugins')
    assert.ok(unconfigured.every((p: { active: boolean; secrets?: string[] }) => !p.active && !p.secrets))
    await member.api(path, 'PUT', enable)
    await admin.api('/plugins/another', 'PUT', enable)
    const inspect = { op: 'inspect' }
    assert.deepEqual(JSON.parse((await admin.api(files, 'POST', inspect)).text), [
      1,
      'undefined',
      'undefined',
      'undefined',
      true,
    ])
    assert.deepEqual(JSON.parse((await member.api(files, 'POST', inspect)).text), [
      1,
      'undefined',
      'undefined',
      'undefined',
      false,
    ])
    assert.equal(JSON.parse((await admin.api(files, 'POST', inspect)).text)[0], 2)
    const inspectCount = async (user: typeof admin) => {
      const report = await user.api('/plugins/journal/diagnostics')
      assert.doesNotMatch(JSON.stringify(report), /only-the-first|process|require/)
      return report.stages.find((s: { stage: string }) => s.stage === 'resource').count
    }
    assert.equal(await inspectCount(admin), 2)
    assert.equal(await inspectCount(member), 1)
    const name = 'scene.json'
    const write = (text: string) => ({ op: 'write', name, text })
    const [first, second] = await Promise.all([
      admin.api(files, 'POST', write('owner')),
      member.api(files, 'POST', write('member')),
    ])
    assert.notEqual(first.version, second.version)
    assert.equal((await admin.api(files, 'POST', { op: 'read', name })).text, 'owner')
    assert.equal((await member.api(files, 'POST', { op: 'read', name })).text, 'member')
    assert.deepEqual((await admin.api('/plugins/another/resources', 'POST', { op: 'list' })).names, [])
    const owner = join(root, 'users', admin.session.account.id, 'plugins', 'journal')
    assert.equal(readFileSync(join(owner, name), 'utf8'), 'owner')
    writeFileSync(join(dir, 'outside.json'), 'private')
    symlinkSync(join(dir, 'outside.json'), join(owner, 'linked'))
    linkSync(join(dir, 'outside.json'), join(owner, 'hard'))
    for (const file of [
      '../outside.json',
      join(dir, 'outside.json'),
      'nested/entry',
      'linked',
      'hard',
      '..\\outside',
      '/absolute',
    ]) {
      const res = await admin.raw(files, 'POST', { op: 'read', name: file })
      assert.equal(res.ok, false, file)
      assert.doesNotMatch(await res.text(), /private/)
    }
    assert.equal((await admin.raw(files, 'POST', { op: 'write', name: '../escape', text: 'out' })).ok, false)
    assert.equal((await admin.raw(files, 'POST', { op: 'remove', name, version: second.version })).ok, false)
    assert.equal(readFileSync(join(owner, name), 'utf8'), 'owner')
    await member.api(files, 'POST', { op: 'remove', name, version: second.version })
    assert.equal((await admin.api(files, 'POST', { op: 'read', name })).text, 'owner')
  } finally {
    await service.close()
  }
})

test('Disk plugins cannot import Node modules, load outside their package or hang the server', async (t) => {
  const root = storage(t)
  const logs: string[] = []
  t.mock.method(console, 'error', (s: string) => logs.push(s))
  install(root, 'os-access', "import {readFile} from 'node:fs/promises';export function activate(){}")
  install(root, 'other-package', "import '../unrelated.mjs';export function activate(){}")
  install(root, 'loop', 'export function activate(){while(true){}}')
  install(root, 'good', source)
  const { admin, service } = await accountsFixture(t, root)
  try {
    for (const id of ['os-access', 'other-package', 'loop']) {
      const failed = await admin.raw(`/plugins/${id}`, 'PUT', enable)
      assert.equal(failed.status, 400)
    }
    assert.equal(logs.length, 3)
    assert.ok((await admin.api('/plugins/good', 'PUT', enable)).active)
    assert.deepEqual(await admin.api('/health'), { status: 'ok' })
  } finally {
    await service.close()
  }
})

test('QuickJS reads live profile summaries and typed values only for its own installation and account', async (t) => {
  const root = storage(t)
  const plugin = `
 export function activate({profiles,resource}){
   resource(async ({name})=>{
     try{
       const result={
         keys:Object.keys(profiles).sort(),
         summaries:await profiles.list(),
         byName:await profiles.findByName('  scene  '),
         byId:await profiles.get(name)
       }
       return {text:JSON.stringify(result)}
     }catch(error){return {text:error.code}}
   })
 }`
  for (const id of ['a', 'b', 'undeclared']) {
    const folder = install(root, id, plugin)
    if (id === 'undeclared') continue
    const path = join(folder, 'manifest.json')
    const definition = JSON.parse(readFileSync(path, 'utf8'))
    definition.settings.push({ key: 'amount', type: 'number', default: 1, label: 'Amount' })
    definition.resources.profileSet = { keys: ['amount'], label: 'Scenes' }
    writeFileSync(path, JSON.stringify(definition))
  }
  const { admin, member, service } = await accountsFixture(t, root)
  try {
    for (const id of ['a', 'b', 'undeclared']) await admin.api(`/plugins/${id}`, 'PUT', enable)
    await member.api('/plugins/a', 'PUT', enable)
    const create = { op: 'create', name: 'Scene', values: { amount: 8 } }
    const saved = { ...(await admin.api('/plugins/a/profiles', 'POST', create)), values: create.values }
    const read = { op: 'read', name: saved.id }
    const get = async (user: typeof admin, id: string) =>
      JSON.parse((await user.api(`/plugins/${id}/resources`, 'POST', read)).text)
    const summary = { id: saved.id, name: 'Scene', revision: 1 }
    assert.deepEqual(await get(admin, 'a'), {
      keys: ['findByName', 'get', 'list'],
      summaries: [summary],
      byName: saved,
      byId: saved,
    })
    for (const data of [await get(admin, 'b'), await get(member, 'a')]) {
      assert.equal(data.byName, null)
      assert.equal(data.byId, null)
      assert.deepEqual(data.summaries, [])
    }
    assert.equal((await admin.api('/plugins/undeclared/resources', 'POST', read)).text, 'PLUGIN_CAPABILITY_DENIED')
    await admin.api('/plugins/a/profiles', 'POST', { ...saved, op: 'update', name: 'Updated', values: { amount: 10 } })
    const after = await get(admin, 'a')
    assert.equal(after.byName, null)
    assert.equal(after.byId.values.amount, 10)
    assert.equal(after.byId.revision, 2)
    await admin.api('/plugins/a/profiles', 'POST', { op: 'remove', id: saved.id, revision: 2 })
    assert.equal((await get(admin, 'a')).byId, null)
  } finally {
    await service.close()
  }
})
