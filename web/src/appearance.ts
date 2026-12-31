import { type CSSProperties, useState } from 'react'
import { z } from 'zod'
import { autoSwipe } from '../../shared/auto-swipe.ts'
import type { ThemeInput, ThemeRecord } from '../../shared/themes.ts'
import { readDeviceSetting } from './accounts/session.ts'
import { useData } from './api.ts'
import { safeMode } from './themes/sheet.ts'
import { useDeviceOptions } from './workspace/device.ts'

const colors = z.partialRecord(z.enum(['text', 'muted', 'quote', 'panel']), z.string().regex(/^#[0-9a-f]{6}$/i))
export const readingSpacing = {
  compact: { line: 1.55, spacing: 4 },
  relaxed: { line: 1.72, spacing: 10 },
}

export const config = z.object({
  themeId: z.string().uuid().nullable().default(null),
  ids: z.boolean().default(false),
  tokens: z.boolean().default(false),
  colors: z.object({ dark: colors.default({}), light: colors.default({}) }).default({ dark: {}, light: {} }),
  colorScheme: z.enum(['dark', 'light']).default(matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  size: z.number().min(12).max(26).default(16),
  line: z.number().min(1.25).max(2.4).default(readingSpacing.compact.line),
  width: z.number().min(35).max(72).default(56),
  spacing: z.number().min(0).max(26).default(readingSpacing.compact.spacing),
  avatars: z.boolean().default(true),
  time: z.boolean().default(true),
  portrait: z.number().min(30).max(72).default(38),
  rounded: z.boolean().default(true),
  follow: z.boolean().default(true),
  enter: z.enum(['auto', 'enter', 'modifier']).default('auto'),
  stream: z.boolean().default(true),
  autoSwipe: autoSwipe.prefault({}),
  actions: z.boolean().default(false),
  userRight: z.boolean().default(true),
  wallpaper: z
    .string()
    .default('plain')
    .transform((value) => (value === 'custom' ? 'custom' : 'plain')),
  custom: z
    .string()
    .regex(/^\/api\/images\/[a-f0-9]{64}$/)
    .optional(),
  opacity: z.number().min(60).max(100).default(92),
  blur: z.number().min(0).max(24).default(10),
  shade: z.number().min(0).max(90).default(10),
})
export type Appearance = z.output<typeof config>

export function useAppearance(ready: boolean) {
  const { value: device, error, save: change } = useDeviceOptions('nobot.appearance', config, readDeviceSetting)
  const [preview, setPreview] = useState<(ThemeInput & { full?: boolean }) | null>(null)
  const {
    data,
    error: themeError,
    isLoading,
    refetch,
  } = useData<ThemeRecord>(ready && device.themeId ? `/themes/${device.themeId}` : null)
  const theme = { data, error: themeError, isLoading, refetch }
  const active = safeMode ? null : (preview ?? (themeError ? null : data))
  const v = active ? { ...device, colorScheme: active.colorScheme } : device
  return { value: v, error, change, theme, preview, setPreview, css: active?.css ?? '' }
}
export type Look = ReturnType<typeof useAppearance>

export function readingStyle(v: Appearance, background?: string) {
  const image = background ?? (v.wallpaper === 'custom' ? v.custom : undefined)
  return {
    ...Object.fromEntries(Object.entries(v.colors[v.colorScheme]).map(([key, hex]) => [`--${key}`, hex])),
    backgroundImage: image ? `linear-gradient(rgb(0 0 0 / ${v.shade}%) 0 100%), url("${image}")` : undefined,
    '--opacity': `${v.opacity}%`,
    '--blur': `${v.blur}px`,
    '--measure': `${v.width}vw`,
    '--portrait': `${v.portrait}px`,
    '--crop': v.rounded ? '50%' : '6px',
    '--reading-size': `${v.size}px`,
    '--reading-line': v.line,
    '--reading-gap': `${v.spacing}px`,
  } as CSSProperties
}
