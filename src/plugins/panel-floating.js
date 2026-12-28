// Report only visible floating surfaces. The parent clips the isolated document to these rectangles,
// leaving the rest of the workspace available to the mouse, touch and scrolling.
;(() => {
  let started = false
  NoBot.onState((state) => {
    if (started || !state.floating) return
    started = true
    const roots = new Set()
    let frame, previous
    // Browsers suspend animation frames when the entire child document is clipped.
    const schedule = () => {
      if (frame === undefined)
        frame = previous && previous !== '[]' ? requestAnimationFrame(measure) : setTimeout(measure, 0)
    }
    const resize = new ResizeObserver(schedule)
    function measure() {
      frame = undefined
      const bounds = []
      for (const element of roots) {
        const style = getComputedStyle(element)
        if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') continue
        const { left, top, right, bottom } = element.getBoundingClientRect()
        if (right > left && bottom > top && right > 0 && bottom > 0 && top < innerHeight && left < innerWidth)
          bounds.push([Math.floor(left), Math.floor(top), Math.ceil(right), Math.ceil(bottom)])
        if (bounds.length === 64) break
      }
      const signature = JSON.stringify(bounds)
      if (previous !== signature) {
        previous = signature
        NoBot.setRegions(bounds)
      }
    }
    function update() {
      for (const el of roots)
        if (el.parentElement !== document.body) {
          resize.unobserve(el)
          roots.delete(el)
        }
      for (const el of document.body.children)
        if (!roots.has(el)) {
          roots.add(el)
          resize.observe(el)
        }
      schedule()
    }
    new MutationObserver(update).observe(document.body, { childList: true })
    new MutationObserver(schedule).observe(document.body, {
      attributes: true,
      attributeFilter: ['style', 'hidden', 'class'],
      subtree: true,
    })
    window.addEventListener('resize', schedule)
    document.addEventListener('transitionend', schedule)
    document.addEventListener('animationend', schedule)
    update()
  })
})()
