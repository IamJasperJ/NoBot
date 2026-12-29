import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

test('Mixed card prose renders passive markup and loads HTTPS images lazily outside safe mode', async (t) => {
  const { page, base, post } = await fixture(t)
  const seen = []
  page.on('request', (request) => {
    if (!request.url().startsWith(base)) seen.push(request)
  })
  const greeting = [
    '**Start** ![Map](https://media.invalid/map.png)',
    '<div id="outside" class="workspace" onclick="window.executed=1" style="color:#123456;position:fixed; background:linear-gradient(red, blue);padding:8px">',
    '<details><summary>Inventory</summary><table><tr><td>Key</td></tr></table></details>',
    '<span style="background:url(https://media.invalid/css);color:green">Safe</span>',
    '<img src="https://media.invalid/other.png" srcset="https://media.invalid/auto" onerror="window.executed=1">',
    '<img src="/api/access"><img src="http://media.invalid/insecure.png">',
    '<style>body{display:none}</style><script>window.executed=1</script><iframe src="https://media.invalid/frame"></iframe>',
    '</div>',
    '`<b>code</b>`',
  ].join('\n\n')
  const actor = await post('/characters', { name: 'Keeper', greeting })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: { title: 'Card' } })
  await page.goto(`${base}/?safe=1`)
  await page.locator('article .rich-message summary').waitFor()
  assert.equal(await page.locator('article iframe').count(), 0)
  assert.equal(seen.length, 0)
  await page.route('https://media.invalid/*.png', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  )
  const load = page.waitForRequest('https://media.invalid/map.png')
  await page.goto(base)
  const prose = page.locator('article .rich-message')
  await prose.locator('summary').click()
  assert.equal(await prose.locator('td').innerText(), 'Key')
  assert.equal(await prose.locator('strong').innerText(), 'Start')
  assert.equal(await prose.locator('code').innerText(), '<b>code</b>')
  assert.equal(
    await prose.locator('img,script,style,iframe:not([sandbox]),[onclick],[id],[class="workspace"]').count(),
    0,
  )
  const panel = prose.locator('div').filter({ hasText: 'Inventory' }).first()
  assert.deepEqual(
    await panel.evaluate((el) => [
      el.style.color,
      el.style.position,
      el.style.padding,
      el.style.backgroundImage.includes('gradient'),
    ]),
    ['rgb(18, 52, 86)', '', '8px', true],
  )
  assert.equal(await prose.getByText('Safe', { exact: true }).evaluate((el) => el.style.backgroundImage), '')
  assert.equal(await page.evaluate(() => window.executed), undefined)
  assert.ok(!(await load).headers().referer)
  const image = prose.frameLocator('iframe[title="Map"]').locator('img')
  await image.evaluate((el) => el.decode())
  assert.equal(await image.evaluate((el) => el.naturalWidth), 1)
  await prose
    .frameLocator('iframe[title="media.invalid"]')
    .locator('img')
    .evaluate((el) => el.decode())
  assert.deepEqual(seen.map((r) => r.url()).sort(), [
    'https://media.invalid/map.png',
    'https://media.invalid/other.png',
  ])
})

test('Saved HTML messages run automatically in a separate document with a draft suggestion channel', async (t) => {
  const { page, base, post } = await fixture(t)
  const greeting = [
    'A path opens.',
    '```html',
    '<style>body { margin:0; color: green }</style>',
    '<button id="move">Walk</button><output></output>',
    '<script>',
    'let isolated=false; try { parent.document.body } catch { isolated = true }',
    "document.querySelector('output').textContent = isolated ? 'Ready' : 'Exposed'",
    "document.querySelector('button').onclick = ()=> {NoBot.suggest('Go north');document.body.style.height='270px'}",
    '</script>',
    '```',
    'Read on.',
  ].join('\n')
  const actor = await post('/characters', { name: 'Keeper', greeting })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: { title: 'Test' } })
  await page.goto(base)
  const source = page.locator('.message-frame iframe')
  const child = source.contentFrame()
  await child.getByText('Ready').waitFor()
  assert.equal(await source.getAttribute('sandbox'), 'allow-scripts')
  assert.equal(await page.locator('#move').count(), 0)
  assert.equal(await page.evaluate(() => window.NoBot), undefined)
  await child.getByRole('button', { name: 'Walk' }).click()
  const option = page.getByRole('button', { name: /加入草稿.*Go north/ })
  await option.waitFor()
  const draft = page.getByLabel('消息草稿')
  assert.equal(await draft.inputValue(), '')
  await option.click()
  assert.equal(await draft.inputValue(), 'Go north')
  await page.waitForFunction(() => document.querySelector('.message-frame iframe')?.height === '270')
  await page.goto(`${base}/?safe=1`)
  await page.locator('article pre').waitFor()
  assert.equal(await source.count(), 0)
})
