import type { CompletionSettings } from '../prompt/generation.ts'

type Marker = { token: string; action: 'stop' | 'speaker' | 'other' }

// Build once per speaker. Keep role labels separate from literal stops so "Anne:" in prose survives.
export function outputPolicy(
  settings: CompletionSettings,
  stops: readonly string[],
  user: string,
  actor: string,
  members: string[],
  impersonate = false,
) {
  const markers: Marker[] = stops.filter(Boolean).map((token) => ({ token, action: 'stop' }))
  const labels = new Map<string, Marker['action']>()
  if (settings.allowUserName === false) labels.set(user, impersonate ? 'speaker' : 'other')
  if (settings.allowActorName === false) labels.set(actor, impersonate ? 'other' : 'speaker')
  if (settings.disableGroupTrimming === false && members.length > 1) {
    for (const name of members) if (name !== actor) labels.set(name, 'other')
  }
  for (const [name, action] of labels) if (name) markers.push({ token: `\n${name}:`, action })
  if (!markers.length) return
  const starts = new Map<string, Marker[]>()
  for (const marker of markers) {
    const key = marker.token[0]!
    if (!starts.has(key)) starts.set(key, [])
    starts.get(key)!.push(marker)
  }
  const initial = markers.filter((m) => m.action !== 'stop').map((m) => ({ ...m, token: m.token.slice(1) }))
  function stream() {
    let pending = ''
    let first = true
    let trim = false
    let stopped = false
    // Delay only a possible split marker. Never rescan text already sent to the UI.
    return (delta: string, final = false) => {
      if (stopped) return ''
      const text = pending + delta
      pending = ''
      let output = '',
        start = 0
      for (let i = 0; i < text.length; i++) {
        if (trim && /[^\S\n]/.test(text[i]!)) {
          start = i + 1
          continue
        }
        trim = false
        const matches = starts.get(text[i]!)
        const list = first ? [...initial, ...(matches ?? [])] : matches
        if (list)
          for (const { token, action } of list) {
            if (text.startsWith(token, i)) {
              output += text.slice(start, i)
              if (action !== 'speaker') {
                stopped = true
                return output
              }
              if (!first) output += '\n'
              start = i + token.length
              i = start - 1
              trim = true
              break
            }
            if (i + token.length > text.length && (!final || action === 'stop') && token.startsWith(text.slice(i))) {
              pending = text.slice(i)
              return output + text.slice(start, i)
            }
          }
        first = false
      }
      return output + text.slice(start)
    }
  }
  return { stream, clean: (text: string) => stream()(text, true) }
}
export type OutputPolicy = ReturnType<typeof outputPolicy>
