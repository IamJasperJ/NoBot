import { createContext, useContext } from 'react'
import { accountsEn } from './accounts/en.ts'
import { chatEn } from './chat/en.ts'
import { imageEn } from './chat/image-en.ts'
import { storyEn } from './chat/story-en.ts'
import { connectionsEn } from './connections/en.ts'
import { en } from './en.ts'
import { libraryEn } from './library/en.ts'
import { pluginsEn } from './plugins/en.ts'
import { regexEn } from './regex/en.ts'
import { bookEn } from './settings/book-en.ts'
import { completionEn } from './settings/completion-en.ts'
import { settingsEn } from './settings/en.ts'
import { macroEn } from './settings/macro-en.ts'
import { variableEn } from './variables/en.ts'
import { workspaceEn } from './workspace/en.ts'
import { worldEn } from './world/en.ts'
export const Language = createContext<'zh' | 'en'>('zh')
const words: Record<string, string> = {
  ...en,
  ...workspaceEn,
  ...worldEn,
  ...storyEn,
  ...accountsEn,
  ...connectionsEn,
  ...chatEn,
  ...imageEn,
  ...libraryEn,
  ...settingsEn,
  ...macroEn,
  ...completionEn,
  ...bookEn,
  ...pluginsEn,
  ...regexEn,
  ...variableEn,
}
const original = (key: string) => key
const translate = (key: string) => (Object.hasOwn(words, key) ? words[key]! : key)
export const useT = () => (useContext(Language) === 'zh' ? original : translate)
