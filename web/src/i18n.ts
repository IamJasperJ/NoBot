import { createContext, use, useContext } from 'react'

export const Language = createContext<'zh' | 'en'>('zh')
const original = (key: string) => key
let dictionary: Promise<typeof import('./english.ts')> | undefined

export function loadEnglish() {
  dictionary ??= import('./english.ts')
  return dictionary
}

export function useT() {
  const language = useContext(Language)
  return language === 'zh' ? original : use(loadEnglish()).translate
}
