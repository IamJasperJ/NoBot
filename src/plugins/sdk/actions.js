// One panel can host scripts from several sources. A button belongs to exactly one script instance.
export function scriptActions(events, fail) {
  const owners = new Map()
  let menu
  function render() {
    if (!menu) {
      menu = document.createElement('details')
      menu.dataset.scriptActions = ''
      menu.style.cssText =
        'position:fixed;bottom:12px;left:12px;max-width:min(320px,90vw);max-height:60vh;overflow:auto;border-radius:10px;background:Canvas;color:CanvasText;box-shadow:0 1px 6px #0003;padding:6px 10px;font:14px system-ui'
      const summary = document.createElement('summary')
      summary.textContent = document.documentElement.lang === 'en' ? 'Script actions' : '脚本操作'
      summary.style.cursor = 'pointer'
      menu.append(summary)
    }
    const list = document.createDocumentFragment()
    for (const { api, visible } of owners.values()) {
      const actions = visible()
      if (!actions.length) continue
      const title = document.createElement('small')
      title.style.display = 'block'
      title.textContent = [api.source?.name, api.name].filter(Boolean).join(' · ')
      list.append(title)
      for (const action of actions) {
        const button = document.createElement('button')
        button.type = 'button'
        button.style.cssText = 'cursor:pointer;margin:3px;padding:4px 8px;max-width:100%;overflow-wrap:anywhere'
        button.textContent = action.name
        button.onclick = async () => {
          button.disabled = true
          try {
            await events.eventEmit(api.buttonEvent(action.name))
          } catch (error) {
            fail(error)
          } finally {
            button.disabled = false
          }
        }
        list.append(button)
      }
    }
    if (!list.childNodes.length) {
      menu.remove()
      return
    }
    menu.replaceChildren(menu.firstElementChild, list)
    if (!menu.isConnected) document.body.append(menu)
  }
  function register(script) {
    const { source, id, name, data, button } = script
    const key = JSON.stringify([source?.kind, source?.id, id ?? owners.size])
    if (owners.has(key)) throw Error('Duplicate script identity')
    let buttons = button?.buttons ?? []
    const api = Object.freeze({
      id,
      name,
      info: script.info ?? '',
      source: source && Object.freeze({ ...source }),
      data: structuredClone(data ?? {}),
      buttonEvent: (label) => `script.action:${key}:${label}`,
      buttons: () => structuredClone(buttons),
      replaceButtons(items) {
        if (
          !Array.isArray(items) ||
          items.length > 32 ||
          items.some(
            (b) =>
              typeof b?.name !== 'string' || !b.name.trim() || b.name.length > 100 || typeof b.visible !== 'boolean',
          ) ||
          new Set(items.map((b) => b.name)).size !== items.length
        )
          throw TypeError('Invalid script buttons')
        buttons = items.map(({ name, visible }) => ({ name, visible }))
        render()
      },
    })
    owners.set(key, { api, visible: () => (button?.enabled === false ? [] : buttons.filter((item) => item.visible)) })
    return api
  }
  return { register, render }
}
