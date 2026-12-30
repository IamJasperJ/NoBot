export interface InjectionPrompt {
  id: string
  position?: 'before' | 'after' | 'in_chat' | 'none'
  depth?: number
  role?: 'system' | 'assistant' | 'user'
  content: string
  filter?: (() => boolean) | (() => Promise<boolean>)
  should_scan?: boolean
}

export interface InjectionApi {
  injectPrompts(prompts: InjectionPrompt[], options?: { once?: boolean }): { uninject: () => void }
  uninjectPrompts(ids: string[]): void
  listPromptInjections(): Array<Required<Omit<InjectionPrompt, 'filter'>> & { once: boolean }>
}

export declare function injectionApi(ctx: object, host: object): InjectionApi
