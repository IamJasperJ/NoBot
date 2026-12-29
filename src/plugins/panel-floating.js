// 只有可交互的界面占用聊天区。无界面的脚本继续接收事件，但不拦截指针。
function watchSurfaces(host) {
  const observed = new Set()
  let pending = false
  let previous = ''
  function schedule() {
    if (pending) return
    pending = true
    // 完全裁掉的 iframe 可能不会收到下一帧。
    if (!previous || previous === '[]') setTimeout(measure, 0)
    else requestAnimationFrame(measure)
  }
  const resize = new ResizeObserver(schedule)

  function measure() {
    pending = false
    const bounds = []
    const elements = new Set()
    const queue = Array.from(document.body.children)
    for (const element of queue) {
      const style = getComputedStyle(element)
      if (style.display === 'none') continue
      elements.add(element)
      const box = element.getBoundingClientRect()
      // 透明定位层经常包着独立按钮和菜单，不能按整个容器计算点击区域。
      if (style.pointerEvents === 'none' || style.visibility !== 'visible' || !box.width || !box.height) {
        queue.push(...element.children)
        continue
      }
      if (style.opacity === '0') continue
      const area = surfaceBounds(element, box)
      if (area[0] < area[2] && area[1] < area[3]) bounds.push(area)
      if (bounds.length === 64) break
    }
    for (const el of observed)
      if (!elements.has(el)) {
        resize.unobserve(el)
        observed.delete(el)
      }
    for (const el of elements)
      if (!observed.has(el)) {
        resize.observe(el)
        observed.add(el)
      }
    const signature = JSON.stringify(bounds)
    if (signature !== previous) {
      previous = signature
      host.setRegions(bounds)
    }
  }

  new MutationObserver(schedule).observe(document.body, {
    childList: true,
    attributes: true,
    attributeFilter: ['style', 'hidden', 'class', 'open'],
    subtree: true,
  })
  window.addEventListener('resize', schedule)
  for (const event of ['transitionstart', 'transitionend', 'animationstart', 'animationend', 'toggle'])
    document.addEventListener(event, schedule, true)
  schedule()
}

// 角标可能伸出按钮边框，按实际 CSS 偏移扩展边界。坐标始终限制在当前阅读区内。
function surfaceBounds(element, box) {
  let { left, top, right, bottom } = box
  for (const pseudo of ['::before', '::after']) {
    const style = getComputedStyle(element, pseudo)
    if (style.content === 'none' || style.position !== 'absolute' || style.display === 'none') continue
    const overhang = (value) => Math.min(0, Number.parseFloat(value) || 0)
    left = Math.min(left, box.left + overhang(style.left))
    top = Math.min(top, box.top + overhang(style.top))
    right = Math.max(right, box.right - overhang(style.right))
    bottom = Math.max(bottom, box.bottom - overhang(style.bottom))
  }
  return [
    Math.max(0, Math.floor(left)),
    Math.max(0, Math.floor(top)),
    Math.min(innerWidth, Math.ceil(right)),
    Math.min(innerHeight, Math.ceil(bottom)),
  ]
}

export function observePresentation(host) {
  if (document.documentElement.dataset.presentation !== 'floating') return
  if (document.body) watchSurfaces(host)
  else document.addEventListener('DOMContentLoaded', () => watchSurfaces(host), { once: true })
}
