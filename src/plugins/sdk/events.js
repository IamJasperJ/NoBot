export function eventApi(host) {
  const tavern_events = Object.freeze({
    MESSAGE_UPDATED: 'message_updated',
    MESSAGE_RECEIVED: 'message_received',
    MESSAGE_EDITED: 'message_edited',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_SENT: 'message_sent',
    WORLDINFO_SCAN_DONE: 'worldinfo_scan_done',
    WORLD_INFO_ACTIVATED: 'world_info_activated',
    CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    CHAT_CHANGED: 'chat_id_changed',
    GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
    GENERATION_STARTED: 'generation_started',
    GENERATION_STOPPED: 'generation_stopped',
    GENERATION_FAILED: 'generation_failed',
    GENERATION_ENDED: 'generation_ended',
    STREAM_TOKEN_RECEIVED: 'stream_token_received',
    SMOOTH_STREAM_TOKEN_RECEIVED: 'stream_token_received',
    MORE_MESSAGES_LOADED: 'more_messages_loaded',
    PERSONA_CHANGED: 'persona_changed',
    PRESET_CHANGED: 'preset_changed',
    OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
    USER_MESSAGE_RENDERED: 'user_message_rendered',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    VARIABLE_UPDATE_ENDED: 'variable_update_ended',
  })
  const listeners = new Map()
  function eventRemoveListener(name, callback) {
    const set = listeners.get(name)
    set?.delete(callback)
    if (!set?.size) listeners.delete(name)
  }
  function add(name, callback, first = false, once = false) {
    if (typeof name !== 'string' || typeof callback !== 'function') throw new TypeError('Invalid listener')
    const set = listeners.get(name) ?? new Map()
    set.delete(callback)
    const item = { once }
    if (first) listeners.set(name, new Map([[callback, item], ...set]))
    else listeners.set(name, set.set(callback, item))
    return {
      stop: () => {
        if (listeners.get(name)?.get(callback) === item) eventRemoveListener(name, callback)
      },
    }
  }
  async function eventEmit(name, ...args) {
    for (const [fn, item] of [...(listeners.get(name) ?? [])]) {
      if (listeners.get(name)?.get(fn) !== item) continue
      if (item.once) eventRemoveListener(name, fn)
      await fn(...args)
    }
  }
  const api = {
    tavern_events,
    eventEmit,
    eventRemoveListener,
    eventClearAll: () => listeners.clear(),
    eventClearEvent: (name) => {
      listeners.delete(name)
    },
    eventClearListener: (fn) => {
      for (const name of listeners.keys()) eventRemoveListener(name, fn)
    },
    eventEmitAndWait: eventEmit,
    eventOn: (name, fn) => add(name, fn),
    eventOnce: (name, fn) => add(name, fn, false, true),
    eventMakeFirst: (name, fn) => add(name, fn, true),
    eventMakeLast: (name, fn) => add(name, fn),
  }
  for (const name of [
    'page.changed',
    'page.visibility',
    'editor.input',
    'editor.focus',
    'editor.blur',
    'editor.selection',
    'editor.submit',
    'message.rendered',
    'panel.changed',
    'branch.changed',
    'generation.busy',
  ]) {
    host.on(name, (detail) => eventEmit(`nobot.${name}`, detail))
  }
  return api
}
