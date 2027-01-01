import type { GeneratedImage, GeneratedRound, ImagePreview } from './generated-images.ts'
import type { ActionOptions } from './plugins.ts'

export type ImageTask = Omit<GeneratedImage, 'rounds' | 'index'> & {
  origin?: GeneratedRound['origin']
  ticket: string
  phase: 'prepare' | 'rewrite' | 'generate' | 'review' | 'failed'
  value: string
  options: ActionOptions
  error?: string
}

export function executing(task: ImageTask) {
  return task.phase !== 'review' && task.phase !== 'failed'
}

export type ImageFeed = { images: GeneratedImage[]; tasks: ImageTask[] }

export type ImagePage = { images: ImagePreview[]; tasks: ImageTask[] }
