import type { GeneratedImage, GeneratedRound } from './generated-images.ts'
import type { ActionOptions } from './plugins.ts'

export type ImageTask = Omit<GeneratedImage, 'rounds' | 'index'> & {
  origin?: GeneratedRound['origin']
  ticket: string
  phase: 'prepare' | 'rewrite' | 'generate' | 'review' | 'failed'
  value: string
  options: ActionOptions
  error?: string
}

export type ImageFeed = { images: GeneratedImage[]; tasks: ImageTask[] }
