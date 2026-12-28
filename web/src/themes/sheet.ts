import { useLayoutEffect, useMemo } from 'react'
import { cssLimit } from '../../../shared/themes.ts'
import type { useT } from '../i18n.ts'

export const safeMode = new URLSearchParams(location.search).get('safe') === '1'

// Process styles only through the browser's CSS parser; do not write them into HTML or modify the site's content security policy.
export function parseStyle(source: string, t: ReturnType<typeof useT>) {
  if (source.length > cssLimit) throw new Error(t('自定义 CSS 超过长度上限。'))
  if (!source.trim()) return null
  if (!('adoptedStyleSheets' in document) || !CSSStyleSheet.prototype.replaceSync)
    throw new Error(t('当前浏览器不支持自定义样式表。'))
  if (/@import\b/i.test(source.replace(/\/\*[\s\S]*?\*\//g, '')))
    throw new Error(t('请直接粘贴 CSS，不能使用 @import。'))
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(source)
  if (!sheet.cssRules.length) throw new Error(t('未找到有效的 CSS 规则。'))
  return sheet
}

export function useStyleSheet(source: string, t: ReturnType<typeof useT>) {
  const { sheet, error } = useMemo(() => {
    try {
      return { sheet: parseStyle(source, t) }
    } catch (e) {
      return { error: e instanceof Error ? e.message : t('无法应用自定义样式。') }
    }
  }, [source, t])
  useLayoutEffect(() => {
    if (!sheet) return
    document.adoptedStyleSheets.push(sheet)
    return () => {
      const sheets = document.adoptedStyleSheets
      const index = sheets.indexOf(sheet)
      if (index >= 0) sheets.splice(index, 1)
    }
  }, [sheet])
  return error
}
