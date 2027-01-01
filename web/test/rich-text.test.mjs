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
  await prose.locator('iframe[title="Map"]').scrollIntoViewIfNeeded()
  const image = prose.frameLocator('iframe[title="Map"]').locator('img')
  await image.evaluate((el) => el.decode())
  assert.equal(await image.evaluate((el) => el.naturalWidth), 1)
  assert.equal(seen.find((request) => request.url() === 'https://media.invalid/map.png')?.headers().referer, undefined)
  await prose.locator('iframe[title="media.invalid"]').scrollIntoViewIfNeeded()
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

test('Remote portraits and landscapes follow the prose measure and their intrinsic aspect ratio', async (t) => {
  const { page, post, base } = await fixture(t)
  const dimensions = { portrait: [120, 240], landscape: [360, 120] }
  for (const [id, [width, height]] of Object.entries(dimensions)) {
    const data = await page.evaluate(
      ([w, h]) => {
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const paint = canvas.getContext('2d')
        paint.fillStyle = '#386977'
        paint.fillRect(0, 0, w, h)
        return canvas.toDataURL().split(',')[1]
      },
      [width, height],
    )
    await page.route(`https://media.invalid/${id}`, (route) =>
      route.fulfill({ contentType: 'image/png', body: Buffer.from(data, 'base64') }),
    )
  }
  const actor = await post('/characters', {
    name: 'Guide',
    greeting: '![portrait](https://media.invalid/portrait)\n\n![landscape](https://media.invalid/landscape)',
  })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.goto(base)
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 880 })
    for (const [id, [w, h]] of Object.entries(dimensions)) {
      const frame = page.locator(`article .external-picture iframe[title="${id}"]`)
      await frame.scrollIntoViewIfNeeded()
      await page.waitForFunction(
        (name) =>
          document
            .querySelector(`article .external-picture iframe[title="${name}"]`)
            ?.style.getPropertyValue('--image-ratio'),
        id,
      )
      const [fw, fh, measure] = await frame.evaluate((el) => [
        el.clientWidth,
        el.clientHeight,
        el.closest('p').clientWidth,
      ])
      assert.ok(fw > 150 && Math.abs(fw - measure) <= 1, JSON.stringify({ fw, measure }))
      assert.ok(Math.abs(fh - (fw * h) / w) <= 2, JSON.stringify({ fw, fh, w, h }))
      const [renderedW, renderedH] = await page
        .frameLocator(`article .external-picture iframe[title="${id}"]`)
        .locator('img')
        .evaluate((el) => [el.clientWidth, el.clientHeight])
      assert.ok(Math.abs(renderedW - fw) <= 1 && Math.abs(renderedH - fh) <= 2)
    }
  }
})

test('Interactive message on long story backscroll', { timeout: 25000 }, async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader' })
  const body = `<html><body><button onclick="this.textContent='North';NoBot.state.set({choice:'North'});NoBot.suggest('go north')">Choose</button><script>NoBot.onRestore(value=>document.querySelector('button').textContent=value.choice)</script></body></html>`
  const history = Array.from({ length: 180 }, (_, i) =>
    JSON.stringify({
      name: 'Reader',
      is_user: false,
      mes: i === 0 ? body : `line ${i} ${'Some text here. '.repeat(20)}`,
    }),
  ).join('\n')
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {}, history })
  await page.goto(base)
  const list = page.locator('#chat')
  for (const number of [120, 180]) {
    await page.getByRole('button', { name: '加载更早的消息' }).click()
    await page.locator(`#chat[data-loaded="${number}"]`).waitFor()
  }
  await list.evaluate((node) => {
    node.scrollTop = 0
  })
  const box = page.locator('.message-frame iframe')
  const option = box.contentFrame().getByRole('button')
  await option.click()
  const suggestion = page.getByRole('button', { name: /加入草稿.*go north/ })
  await suggestion.waitFor()
  assert.equal(await option.textContent(), 'North')
  await page.getByLabel('消息草稿').focus()
  await list.evaluate((node) => {
    node.scrollTop = node.scrollHeight
  })
  await box.waitFor({ state: 'detached' })
  await list.evaluate((node) => {
    node.scrollTop = 0
  })
  await option.waitFor()
  assert.equal(await option.textContent(), 'North')
  await suggestion.click()
  assert.equal(await page.getByLabel('消息草稿').inputValue(), 'go north')
  await assert.rejects(
    option.evaluate(() => NoBot.state.set('x'.repeat(17000))),
    /Invalid message state/,
  )
})
