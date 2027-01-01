import { type ErrorCode, en, errors } from './en.ts'

type Values = Record<string, string | number>

function interpolate(pattern: string, values: Values) {
  return pattern.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : match,
  )
}

// Keep the diagnostic in English. Only the HTTP and streaming boundaries choose a display language.
export class DomainError extends Error {
  readonly code: ErrorCode
  readonly values: Values

  readonly detail?: { label: string; name: string; field?: string }

  constructor(code: ErrorCode, values: Values = {}, detail?: DomainError['detail']) {
    super(interpolate(errors[code][1], values))
    this.name = new.target.name
    this.code = code
    this.values = values
    this.detail = detail
  }

  get key() {
    return errors[this.code][0]
  }
}

export class Conflict extends DomainError {}

export type Translator = (value: string | Error) => string
export function translator(getLanguage: () => 'zh' | 'en'): Translator {
  return function t(value): string {
    const key = typeof value === 'string' ? value : value instanceof DomainError ? value.key : value.message
    const localized = getLanguage() === 'en' && Object.hasOwn(en, key) ? en[key]! : key
    if (!(value instanceof DomainError)) return localized
    const text = interpolate(localized, value.values)
    return value.detail ? `${text} ${t(value.detail.label)} · ${value.detail.name}` : text
  }
}
