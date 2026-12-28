// This bootstrap runs in the sandbox, never in the chat document. The port belongs to one message.
;(() => {
  const { port1, port2 } = new MessageChannel()
  const send = port1.postMessage.bind(port1)
  port1.onmessage = ({ data }) => {
    if (typeof data !== 'string') return
    port1.onmessage = null
    document.open()
    Object.defineProperty(window, 'NoBot', {
      value: Object.freeze({
        suggest(text) {
          if (typeof text !== 'string' || !text.trim() || text.length > 2000) throw new TypeError('Invalid suggestion')
          send({ type: 'suggest', text })
        },
      }),
    })
    window.addEventListener('error', () => send({ type: 'error' }))
    window.addEventListener('unhandledrejection', () => send({ type: 'error' }))
    document.write(data)
    document.close()
    let height = 0
    const observer = new ResizeObserver(() => {
      const size = Math.ceil(document.documentElement.getBoundingClientRect().height)
      if (size === height) return
      height = size
      send({ type: 'height', height })
    })
    observer.observe(document.documentElement)
    send({ type: 'ready' })
  }
  parent.postMessage('nobot.message', '*', [port2])
})()
