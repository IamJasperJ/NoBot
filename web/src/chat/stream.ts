// A snapshot starts a new stream. Only the last draft subscribes to its text deltas.
export function liveText(text = '') {
  const listeners = new Set<() => void>()
  return {
    read: () => text,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    append(delta: string) {
      text += delta
      for (const listener of listeners) listener()
    },
  }
}
export type LiveText = ReturnType<typeof liveText>
