type Actor = { name: string; muted: boolean; id: string }

// Insert names literally. Group macros preserve roster order and char resolves to the current speaker.
export function participantNames(user: string, char: string, actors: Actor[], speaker?: string) {
  const group = actors.length > 1 ? actors.map((a) => a.name).join(', ') : char
  return {
    user,
    char,
    group,
    charifnotgroup: group,
    groupnotmuted:
      actors.length > 1
        ? actors
            .filter((a) => !a.muted)
            .map((a) => a.name)
            .join(', ')
        : char,
    notchar: [...actors.filter((a) => a.id !== speaker && !a.muted).map((a) => a.name), user].join(', '),
  }
}
