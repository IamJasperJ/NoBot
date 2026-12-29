import assert from 'node:assert/strict'

export async function answer(page, title, action) {
  const dialog = page.getByRole('dialog', { name: title })
  const cancel = dialog.getByRole('button', { name: '取消', exact: true })
  await cancel.waitFor()
  assert.ok(await cancel.evaluate((node) => node === document.activeElement))
  const message = await dialog.innerText()
  await dialog.getByRole('button', { name: action, exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  return message
}
