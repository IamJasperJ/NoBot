import { useEffect, useId, useRef, useState } from 'react'

export function usePopup(navigation?: 'both' | 'vertical') {
  const id = useId()
  const [expanded, expand] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!expanded) return
    function outside(event: Event) {
      if (!root.current?.contains(event.target as Node)) expand(false)
    }
    function key(event: KeyboardEvent) {
      if (event.isComposing || event.defaultPrevented) return
      if (event.key === 'Escape') {
        // Close the list first so the same Escape key press is not also passed to stop generation or exit reading.
        event.preventDefault()
        event.stopPropagation()
        expand(false)
        trigger.current?.focus()
      } else if (
        navigation &&
        !(event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) &&
        (event.key === 'ArrowUp' ||
          event.key === 'ArrowDown' ||
          (navigation === 'both' && ['ArrowLeft', 'ArrowRight'].includes(event.key)))
      ) {
        const items = Array.from(root.current!.querySelectorAll<HTMLButtonElement>('li button:enabled'))
        if (!items.length) return
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        event.preventDefault()
        const next =
          event.key === 'ArrowDown' || event.key === 'ArrowRight'
            ? (index + 1) % items.length
            : (index <= 0 ? items.length : index) - 1
        items[next]?.focus()
      }
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', key, true)
    }
  }, [expanded, navigation])
  return { id, root, trigger, expanded, expand }
}
