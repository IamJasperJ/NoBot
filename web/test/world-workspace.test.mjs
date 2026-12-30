import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
async function setup(t) {
  const { page, post, base } = await fixture(t)
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const btn = (name, root = page) => root.getByRole('button', { name, exact: true })
  const a = await post('/characters', { name: 'River', greeting: 'Arrival' })
  const b = await post('/characters', { name: 'Field' })
  const world = await post('/worlds', {
    name: 'Island',
    description: 'Coast',
    worldTime: 'First day',
    actors: [a.id, b.id],
  })
  await page.goto(base)
  return { page, base, get, btn, post, a, b, world }
}

test('An empty custom world can be edited or deleted, and detaching a member preserves the original card', async (t) => {
  const { page, btn, world, get, b } = await setup(t)
  await btn('世界设置').click()
  const panel = page.locator('#world')
  await panel.getByLabel('世界名称').fill('Harbor')
  await panel.getByLabel('剧情时间').fill('Third winter')
  await btn('保存世界设置').click()
  await page.getByText('世界设置已保存', { exact: true }).waitFor()
  const result = await get(`/worlds/${world.id}`)
  assert.equal(result.world.worldTime, 'Third winter')
  assert.equal(result.world.name, 'Harbor')
  await panel.getByText('世界成员', { exact: false }).first().click()
  await btn('移出世界 · Field').click()
  await answer(page, '移出世界 · Field', '移出世界')
  await btn('移出世界 · Field').waitFor({ state: 'detached' })
  assert.equal((await get(`/characters/${b.id}`)).name, 'Field')
  await btn('删除世界').click()
  await answer(page, '删除世界 · Harbor', '永久删除')
  await page.getByText('世界已删除', { exact: true }).waitFor()
  assert.equal((await get('/resume')).worldId, 1)
  assert.equal(await btn('世界地图').count(), 0)
  assert.equal((await get('/worlds')).length, 1)
})

test('An atlas marker opens only its chat, retains drafts and lets users place and discover gated landmarks', async (t) => {
  const { page, world, a, btn, get, post } = await setup(t)
  const root = `/worlds/${world.id}`
  const chat = await post(`${root}/chats`, { roster: { actors: [a.id], muted: [] }, options: { title: 'Hall' } })
  await page.reload()
  const open = async () => {
    await btn('世界地图').click()
    await page.locator('#atlas .map-canvas').waitFor()
  }
  const sheet = page.locator('#atlas')
  const draft = page.locator('.draft')
  await draft.fill('Unsent at the hall')
  await open()
  await sheet.getByLabel('选择地图底图').setInputFiles({ name: 'map.png', mimeType: 'image/png', buffer: png })
  await sheet.locator('.map-canvas img').waitFor()
  await btn('新建地点').click()
  const place = btn('在图上选点')
  const box = await place.boundingBox()
  await place.click({ position: { x: box.width / 4, y: box.height / 2 } })
  await sheet.getByLabel('地点名称').fill('Library')
  await sheet.getByLabel('地点描述').fill('Reading room')
  await btn('创建地点与会话').click()
  await sheet.waitFor({ state: 'detached' })
  await page.locator('.tracker').getByText('Reading room').waitFor()
  const other = (await get('/resume')).chat
  assert.notEqual(other.cursor.id, chat.id)
  assert.ok(Math.abs(other.location.x - 25) < 1)
  assert.ok(Math.abs(other.location.y - 50) < 1)
  assert.equal(await draft.inputValue(), '')
  await open()
  await btn('进入地点 · Hall').click()
  await sheet.waitFor({ state: 'detached' })
  assert.equal(await draft.inputValue(), 'Unsent at the hall')
  await open()
  await btn('编辑地点 · Hall').click()
  await sheet.getByLabel('地点名称').fill('North hall')
  await btn('保存地点').click()
  await btn('进入地点 · North hall').waitFor()
  await sheet.getByRole('button', { name: /当前地点地标/ }).click()
  for (const [name, detail, required] of [
    ['Case', 'Secret in case', 1],
    ['Key', 'Brass', 0],
  ]) {
    await btn('新建地标').click()
    await sheet.getByLabel('地标名称').fill(name)
    await sheet.getByLabel('观察内容').fill(detail)
    await sheet.getByLabel('解锁所需的已发现地标数').fill(String(required))
    await btn('保存地标').click()
    await btn(`观察地标 · ${name}`).waitFor()
  }
  assert.ok(await btn('观察地标 · Case').isDisabled())
  assert.doesNotMatch(await sheet.innerText(), /Secret in case/)
  await btn('观察地标 · Key').click()
  await sheet.getByText('Brass', { exact: true }).first().waitFor()
  await btn('观察地标 · Case').click()
  await sheet.getByText('Secret in case', { exact: true }).first().waitFor()
  assert.equal((await get(`${root}/atlas`)).items.length, 2)
  await btn('编辑地标 · Case').click()
  await sheet.getByLabel('观察内容').fill('Other detail')
  await btn('保存地标').click()
  await btn('观察地标 · Case').waitFor()
  assert.equal((await get(`${root}/atlas`)).items.length, 1)
  await btn('删除地标 · Case').click()
  await answer(page, '删除地标 · Case', '删除')
  await btn('观察地标 · Case').waitFor({ state: 'detached' })
  await page.reload()
  await open()
  assert.equal(await sheet.locator('.map-canvas img').count(), 1)
  await btn('移除底图').click()
  await answer(page, '移除地图底图？', '移除')
  await sheet.locator('.map-canvas img').waitFor({ state: 'detached' })
  assert.equal((await get(`${root}/atlas`)).locations.length, 2)
  assert.equal((await get('/resume')).chat.cursor.id, chat.id)
})

test('JSONL import creates a distinct conversation and restores swipes only in the default world', async (t) => {
  const { page, base, btn, post, world, a, get } = await setup(t)
  const payload = [
    {
      chat_metadata: { title: 'Archive', variables: { hp: 12 }, script_injects: { note: { value: 'never enabled' } } },
    },
    { is_user: true, name: 'Me', mes: 'Q', extra: { badge: 'traveler' } },
    { is_user: false, is_system: true, name: 'SillyTavern System', mes: 'system notice' },
    { is_user: false, is_system: true, name: 'River', mes: 'Hidden reply' },
    { is_user: false, name: 'River', mes: 'A', swipe_id: 0, swipes: ['A', 'B'] },
  ]
    .map((v) => JSON.stringify(v))
    .join('\n')
  const payloadHeader = JSON.parse(payload.split('\n')[0]).chat_metadata
  const original = await post('/worlds/1/chats', { roster: { actors: [a.id], muted: [] }, options: { title: 'Old' } })
  const importFile = async (allow) => {
    await page.goto(base)
    await btn('管理会话').click()
    await btn('导入会话').click()
    const panel = page.locator('#importChat')
    await panel
      .getByLabel('聊天记录文件')
      .setInputFiles({ name: 'archive.jsonl', mimeType: 'application/x-ndjson', buffer: Buffer.from(payload) })
    assert.equal(await panel.getByLabel('同时导入备选回复').count(), allow ? 1 : 0)
    await panel.getByText(/角色与人设/).click()
    await panel.getByLabel('添加成员', { exact: true }).selectOption(a.id)
    await btn('导入为新会话').click()
    await panel.waitFor({ state: 'detached' })
    const { chat } = await get('/resume')
    assert.equal(chat.options.title, 'Archive')
    assert.equal(chat.messages.length, 3)
    assert.equal(chat.messages[1].speakerId, chat.members.find((m) => m.characterId === a.id).id)
    assert.equal(chat.messages[1].content, 'Hidden reply')
    assert.equal(chat.messages[1].excluded, true)
    await btn('管理会话').click()
    const library = page.locator('#chats')
    await library.getByText('会话设置', { exact: true }).click()
    const link = library.getByRole('link', { name: '导出会话' })
    assert.doesNotMatch(await link.getAttribute('href'), /excluded=true|metadata=true/)
    const bare = await (await apiFetch(new URL(await link.getAttribute('href'), base))).text()
    assert.doesNotMatch(bare, /script_injects|badge|variables/)
    await library.getByLabel('包含会话变量和扩展数据').check()
    await library.getByLabel('同时导出已排除的消息').check()
    const res = await apiFetch(new URL(await link.getAttribute('href'), base))
    const exported = await res.text()
    assert.equal(res.status, 200)
    assert.doesNotMatch(exported, /system notice/)
    assert.deepEqual(JSON.parse(exported.split('\n')[0]).chat_metadata, payloadHeader)
    assert.deepEqual(JSON.parse(exported.split('\n')[1]).extra, { badge: 'traveler' })
    assert.partialDeepStrictEqual(JSON.parse(exported.split('\n')[2]), { mes: 'Hidden reply', is_system: true })
    await btn('管理会话').click()
    if (allow) {
      await btn('下一版').click()
      await page.locator('#chat').getByText('B', { exact: true }).waitFor()
    } else assert.equal(await btn('下一版').count(), 0)
  }
  await importFile(true)
  assert.equal((await get(`/worlds/1/chats/${original.id}`)).messages[0].content, 'Arrival')
  await post(`/worlds/${world.id}/select`, {})
  await importFile(false)
})

test('Coincident markers near the map edge open an explicit chooser, including on a phone', async (t) => {
  const { page, world, post, get, btn } = await setup(t)
  const ids = []
  for (const name of ['First', 'Second']) {
    const item = await post(`/worlds/${world.id}/chats`, {
      roster: { actors: [], muted: [] },
      options: { title: name },
      location: { x: 0, y: 0, name, description: '' },
    })
    ids.push(item.id)
  }
  await post(`/worlds/${world.id}/chats`, {
    roster: { actors: [], muted: [] },
    options: { title: 'Harbour' },
    location: { x: 25, y: 70, name: 'Harbour', description: '' },
  })
  await page.setViewportSize({ width: 360, height: 720 })
  await page.reload()
  await btn('展开导航栏').click()
  await btn('世界地图').click()
  const cluster = btn('重叠标记 · 2')
  await btn('进入地点 · Harbour').getByText('Harbour').waitFor()
  assert.ok(await page.locator('.map-canvas').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await cluster.click()
  await btn('进入地点 · First').click()
  await page.locator('#atlas').waitFor({ state: 'detached' })
  assert.equal((await get('/resume')).chat.cursor.id, ids[0])
})
