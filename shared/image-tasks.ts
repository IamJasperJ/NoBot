import type { GeneratedImage } from './generated-images.ts'
import type { ActionOptions } from './plugins.ts'

export type ImageTask = Omit<GeneratedImage, 'rounds' | 'index'> & {
  ticket: string
  phase: 'prepare' | 'rewrite' | 'generate' | 'failed'
  value: string
  options: ActionOptions
  error?: string
}

export type ImageFeed = { images: GeneratedImage[]; tasks: ImageTask[] }
