import type { BuildInput } from '@nobot/core'
import type {
  AttachmentDTO,
  BackgroundDTO,
  ChannelCapabilities,
  CharacterDTO,
  ChatDTO,
  ChatMessage,
  CommandDescription,
  ExtensionPermissions,
  ExtensionSettingField,
  GenerateEvent,
  MessageDTO,
  MessageMeta,
  MessageRole,
} from '@nobot/shared'
import type { Context, Hono } from 'hono'
import type { ToolDefinition } from '../tools'
import type { BackgroundTasks } from './tasks'

/**
 * 扩展系统（v2）。一个扩展可以同时有后端和前端两部分。
 *
 * 第三方扩展放在 data/extensions/<目录>/，目录结构：
 *   manifest.json   必需：{ id, name, version, description, author?, server?, client?, style? }
 *   server.ts       可选（manifest.server 指定文件名）：后端部分，默认导出 defineExtension({...})
 *   client.js       可选（manifest.client 指定文件名）：前端部分，浏览器里加载的 ES 模块，
 *                   默认导出 activate(api)，api 的类型见 apps/web/src/extensions/types.ts
 *   style.css       可选（manifest.style 指定文件名）：自动注入页面的样式
 * 兼容旧写法：没有 manifest.json、只有 index.ts 的目录，当作只有后端部分的扩展。
 *
 * 注意：扩展代码直接在后端进程和浏览器里运行，能做任何事，只安装你信任的扩展。
 * 完整示例见 examples/extensions/hello-world。
 */

export interface ExtensionManifest {
  id: string
  name: string
  version: string
  description: string
  /** 未声明时按第一版接口处理；不兼容时在执行代码之前拒绝加载。 */
  apiVersion?: number
  author?: string
  permissions?: ExtensionPermissions
  /** 后端入口文件（相对扩展目录） */
  server?: string
  /** 前端入口文件（ES 模块，浏览器直接加载，不经过打包） */
  client?: string
  /** 样式文件 */
  style?: string
}

/** 每个扩展自己的持久化存储（存在 settings 表里，键为 extdata:<扩展 id>:<key>） */
export interface ExtensionStorage {
  get<T = unknown>(key: string): T | undefined
  set(key: string, value: unknown): void
  delete(key: string): void
}

export type SpeechResult =
  | { kind: 'unavailable'; reason: 'audio-disabled' | 'tts-disabled' | 'no-voice' }
  | {
      kind: 'audio'
      files: {
        path: string
        mime: string
        durationMs?: number
        speakerId?: string
        text: string
        speakerName?: string
      }[]
    }
export type TranscriptionResult =
  | { kind: 'unavailable'; reason: 'audio-disabled' | 'asr-disabled' }
  | {
      kind: 'transcript'
      text: string
      language?: string
      durationMs?: number
    }

/** 扩展通过宿主复用当前会话的生成、附件和消息能力。 */
export interface ExtensionHost {
  synthesizeSpeech(
    chatId: string,
    messageId: string,
    opts?: { signal?: AbortSignal; segments?: import('@nobot/core/stage').TtsSegment[] },
  ): Promise<SpeechResult>
  transcribe(
    bytes: Uint8Array,
    mime: string,
    opts?: {
      language?: 'auto' | 'zh' | 'en'
      durationMs?: number
      signal?: AbortSignal
    },
  ): Promise<TranscriptionResult>
  /** 房间操作直接调用房间服务，保留真实成员参数，避免以宿主权限绕过房间校验。 */
  generate: typeof import('../services/generation/generation').startGeneration
  /**
   * 让角色主动发言（不需要用户消息）。当前用户主持的房间走房间回合，以房主身份、非手动触发，
   * 房主不受访客额度限制，会广播房间事件；否则等同 generate 的 trigger 模式。正在生成时抛出 409 GENERATING。
   * instruction 只对这一轮生效、不入库；空白字符串视为没有指令。
   * onEvent 只订阅本次任务（含房间回合），返回取消订阅函数；取消订阅不停止生成。
   */
  trigger(
    chatId: string,
    opts?: { speakerId?: string; instruction?: string; onEvent?: (event: GenerateEvent) => void },
    // biome-ignore lint/suspicious/noConfusingVoidType: 兼容现有返回 void 的宿主实现和测试替身。
  ): void | (() => void)
  subscribe: typeof import('../services/generation/generation').subscribe
  abort: typeof import('../services/generation/generation').abortGeneration
  swipe: typeof import('../services/chats').swipe
  editMessage: typeof import('../services/chats').editMessage
  deleteMessage: typeof import('../services/chats').deleteMessage
  activateMessage: typeof import('../services/chats').activateMessage
  branchChat: typeof import('../services/chats').branchChat
  createChat: typeof import('../services/chats').createChat
  listChats(
    filter?: Parameters<typeof import('../services/chats').listChats>[0],
  ): ReturnType<typeof import('../services/chats').listChats>
  performCheck: typeof import('../services/trpg/trpg').performCheck
  listGeneratedImages(
    characterId: string,
  ): { chatId: string; messageId: string; image: AttachmentDTO; prompt: string; createdAt: number }[]
  getCharacter(id: string): CharacterDTO
  /** 浅合并角色扩展数据，保留其他扩展的键。 */
  updateCharacterExtensions(id: string, patch: Record<string, unknown>): CharacterDTO
  readAvatar(kind: 'character' | 'persona', id: string): Promise<Uint8Array | null>
  /** 静默组装当前会话并生成纯文本，不保存消息；includeHistory 默认启用。 */
  quietPrompt(opts: {
    chatId: string
    instruction: string
    speakerId?: string
    role?: 'system' | 'user'
    includeHistory?: boolean
    /** 固定任务开始时的历史，防止异步占位或新消息改变提炼对象。 */
    leafId?: string | null
    /** 如这些消息未进入组装结果，发请求前返回错误。 */
    requiredHistoryIds?: readonly string[]
    /** 图片提炼保留剧情文字，不模仿舞台格式，并禁止历史工具调用。 */
    purpose?: 'image'
    maxTokens?: number
    connectionId?: string
    model?: string
    avatar?: Uint8Array
    signal?: AbortSignal
  }): Promise<string>
  /** 直接请求模型，不组装上下文；省略 chatId 时只读主人的全局默认配置，不组装角色或历史；否则连接和采样参数跟随会话，去掉思考并记录扩展日志。 */
  complete(opts: {
    chatId?: string
    messages: ChatMessage[]
    /** 原生表情标注仅传内存图片，日志隐藏图片数据。 */
    avatar?: Uint8Array
    summary: string
    connectionId?: string
    model?: string
    maxTokens?: number
    signal?: AbortSignal
  }): Promise<string>
  saveImage(bytes: Uint8Array): Promise<AttachmentDTO>
  saveBackground(
    bytes: Uint8Array,
    opts: { name: string; source: 'upload' | 'generated'; chatId?: string; description?: string; signal?: AbortSignal },
  ): Promise<BackgroundDTO>
  setChatBackground(chatId: string, backgroundId: string | null): void
  /** 追加消息并切换叶子；生成期间拒绝追加。 */
  appendMessage(
    chatId: string,
    message: { role: MessageRole; content: string; speakerId?: string | null; meta?: MessageMeta },
  ): MessageDTO
  /** 浅合并元数据，数组整体替换，并发出 message:updated。 */
  updateMessageMeta(messageId: string, patch: Partial<MessageMeta>): MessageDTO
  /** limit 为 0 时只返回会话、角色和人设信息，不读取消息路径。 */
  getChatInfo(
    chatId: string,
    limit?: number,
  ): {
    chat: ChatDTO
    characters: {
      id: string
      name: string
      description: string
      personality: string
      scenario: string
      muted: boolean
      extensions: Record<string, unknown>
      avatarUrl: string | null
    }[]
    persona: { id?: string; name: string; description: string; avatarUrl: string | null }
    messages: MessageDTO[]
  }
  /** 每 300ms 检查文本生成状态，空闲后返回；超时或 signal 中止都会结束等待。 */
  waitIdle(chatId: string, timeoutMs: number, signal?: AbortSignal): Promise<void>
  isGenerating(chatId: string): boolean
  log(entry: {
    chatId?: string | null
    kind: 'extension' | 'image'
    status: 'ok' | 'error'
    model?: string | null
    durationMs?: number
    summary: string
    request?: unknown
    response?: unknown
  }): void
}

export interface ExtensionContext {
  /** 宿主始终提供；可选声明兼容旧扩展自行构造的上下文，后台上下文则为必填。 */
  channels?: ExtensionChannels
  host: ExtensionHost
  /** 这个扩展当前的设置（已合并默认值） */
  settings: Record<string, unknown>
  /** 当前会话 id；在非会话场景（自定义接口、全局事件）里为空字符串 */
  chatId: string
  /** 生成宿主传入实际发言角色，动态工具按角色裁剪。 */
  speakerId?: string
  storage: ExtensionStorage
}

/** 后端事件：扩展可以订阅，做记录、统计、同步等事情。事件处理出错不影响主流程 */
export type ServerEvent =
  | { type: 'message:saved'; message: MessageDTO }
  | { type: 'message:updated'; message: MessageDTO }
  | { type: 'message:deleted'; chatId: string; messageIds: string[] }
  | { type: 'generation:complete'; chatId: string }
  | { type: 'chat:created'; chatId: string }
  | { type: 'character:updated'; characterId: string }

export interface ExtensionHooks {
  /** 组装 Prompt 之前：可以修改组装输入（比如给角色描述追加内容），返回新的输入 */
  beforePrompt?: (input: BuildInput, ctx: ExtensionContext) => BuildInput
  /** 组装 Prompt 之后、发送之前：可以修改最终的 messages（不影响已保存的聊天记录） */
  afterPrompt?: (messages: ChatMessage[], ctx: ExtensionContext) => ChatMessage[]
  /** 用户消息入库之前 */
  transformInput?: (text: string, ctx: ExtensionContext) => string
  /** 角色回复生成完、入库之前 */
  transformOutput?: (text: string, ctx: ExtensionContext) => string
  /** 订阅后端事件 */
  onEvent?: (event: ServerEvent, ctx: ExtensionContext) => void | Promise<void>
}

export interface Extension {
  /** 热重载或卸载时释放扩展自行创建的资源。 */
  dispose?: () => void | Promise<void>
  id: string
  name: string
  description: string
  version: string
  /** 没有用户设置过时是否启用（内置扩展默认启用，第三方默认关闭） */
  enabledByDefault?: boolean
  settingsSchema?: ExtensionSettingField[]
  defaultSettings?: Record<string, unknown>
  /** 宏：名字（小写）→ 处理函数，参数是 {{名字::参数}} 里 :: 之后的部分 */
  macros?: Record<string, (arg: string, ctx: ExtensionContext) => string>
  /**
   * 工具的第二个参数提供 signal，网络和静默模型请求必须传递该信号。
   * 返回 images 可包含附件 id 或 { bytes: Uint8Array, mime: string }，最多四张、每张不超过 10MB；
   * 宿主复用上传解码与存储，把附件写入工具消息 meta.images，下一轮按视觉能力和预算发送。
   * timeoutMs 默认 60000，确需更长执行时间时可显式覆盖。
   */
  tools?: ToolDefinition[] | ((ctx: ExtensionContext) => ToolDefinition[])
  commands?: (CommandDescription & {
    // biome-ignore lint/suspicious/noConfusingVoidType: 命令允许只产生副作用，保持扩展实现的 void 返回类型。
    run: (ctx: ExtensionContext, args: Record<string, string>, text: string) => Promise<string | void>
  })[]
  hooks?: ExtensionHooks
  /**
   * 自定义后端接口：在传入的 Hono 子应用上注册路由，挂载在 /api/ext/<扩展 id>/ 下。
   * 例如 app.get('/ping', (c) => c.json({ ok: true })) → GET /api/ext/<id>/ping。
   * 扩展被停用时这些接口返回 404。
   * 设置项 optionsSource 对应 POST /api/ext/<id>/<optionsSource>，请求体 { settings, chatId? }，
   * 返回 { options: { value: string, label: string }[] }；失败返回错误 JSON。
   * settings 是当前未保存的表单草稿，可用 await parseSettingsDraft(c, ctx.settings) 和保存值合并。
   */
  routes?: (app: Hono, ctx: Omit<ExtensionContext, 'chatId'>) => void
  /**
   * 无登录入口 /hooks/<扩展 id>/<用户 handle>/...。宿主拒绝未知、外部、禁用用户和未启用扩展，
   * 并在所属用户的 runAsUser 中调用；扩展必须自行验签，不能把 URL 或 handle 当作授权。
   * 可使用 hono/bun 的 upgradeWebSocket：宿主转交原始 Request 与 Bun Server，index 注册通用 websocket。
   * 升级前自行验证凭据；WS 回调必须捕获 currentUser 并显式 runAsUser，停止时关闭连接。
   */
  publicRoutes?: (app: Hono, ctx: Omit<ExtensionContext, 'chatId'>) => void
  /** 每用户后台生命周期；第三方需要 background 权限批准，重载、禁用、卸载或关闭用户库时先中止 signal。 */
  startBackground?: (
    ctx: Omit<ExtensionContext, 'chatId'> & { tasks: BackgroundTasks; channels: ExtensionChannels },
    signal: AbortSignal,
  ) => void | Promise<void>
}

export function defineExtension(extension: Extension): Extension {
  return extension
}

/** 缓存解析结果，草稿、会话和工作流检查共用同一次请求体读取。 */
const draftBodies = new WeakMap<Context, Promise<Record<string, unknown>>>()
export function draftBody(c: Context): Promise<Record<string, unknown>> {
  let body = draftBodies.get(c)
  if (!body) {
    body = c.req
      .json<unknown>()
      .then((value) =>
        value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {},
      )
      .catch(() => ({}))
    draftBodies.set(c, body)
  }
  return body
}
/** POST 草稿只接受 JSON 对象；缺失或格式错误时沿用已保存设置。 */
/** 密钥类设置（secret 字段）返回给前端时换成这个占位串，前端原样传回时表示「没改」 */
export const SECRET_MASK = '••••••••'

/** 草稿里还是占位串的密钥换回保存的原值（拉取模型、测试连接这类接口用的是表单草稿） */
export function restoreSecrets(draft: Record<string, unknown>, saved: Record<string, unknown>) {
  const result = { ...draft }
  for (const [key, value] of Object.entries(result)) if (value === SECRET_MASK) result[key] = saved[key] ?? ''
  return result
}

export async function parseSettingsDraft(c: Context, saved: Record<string, unknown>): Promise<Record<string, unknown>> {
  const draft = (await draftBody(c)).settings
  return draft && typeof draft === 'object' && !Array.isArray(draft)
    ? { ...saved, ...restoreSecrets(draft as Record<string, unknown>, saved) }
    : { ...saved }
}
export async function draftChatId(c: Context): Promise<string | undefined> {
  const chatId = (await draftBody(c)).chatId
  return typeof chatId === 'string' ? chatId : undefined
}

/** 插件渠道只接收宿主已经拆分、限速的单段纯文本。 */
export interface ChannelProviderDefinition {
  id: string
  name: string
  riskNotice?: string
  scopes: ('private' | 'group')[]
  canInitiate: boolean
  limits: { maxTextLength: number; minIntervalMs?: number; perMinute?: number }
  media: { inboundImages: boolean; outboundImages: boolean; voice: boolean }
  defaults?: {
    newLocation?: { private?: 'auto' | 'approve' | 'existing-only'; group?: 'auto' | 'approve' | 'existing-only' }
    /**
     * 新建群绑定的触发方式，省略为 follow-room（按房间规则接话）。
     * 平台限速紧时可以设成 mention：只有 @ 本账号的消息触发回复，其他群消息仍记入房间历史
     */
    trigger?: { group?: 'all' | 'follow-room' | 'mention' | 'reply' | 'command' }
  }
  accountFields: ExtensionSettingField[]
  /** 账号由扩展自己用 ensureAccount 管理；渠道页不提供手动添加。省略时 accountFields 为空即视为托管。 */
  managedAccounts?: boolean
  /**
   * 覆盖渠道页按能力显示的内容（在内置的「不支持」清单之上合并）。
   * 平台用不上的项写 unsupported，由扩展自己设置的项写 managed，界面上会停用并说明原因。
   */
  capabilities?: ChannelCapabilities
  promptHint?: string
  start(account: ChannelProviderAccount, io: ChannelProviderIO, signal: AbortSignal): void | Promise<void>
  sendImage?(
    account: ChannelProviderAccount,
    message: { chatId: string; bytes: Uint8Array; mime: string; replyTo?: string },
    signal: AbortSignal,
  ): Promise<{ id: string }>
  send(
    account: ChannelProviderAccount,
    message: { chatId: string; text: string; replyTo?: string },
    signal: AbortSignal,
  ): Promise<{ id: string }>
}
export interface ChannelProviderAccount {
  id: string
  config: Record<string, unknown>
  cursor: unknown
}
export interface ChannelInboundMessage {
  id: string
  chat: { id: string; title: string; scope?: 'private' | 'group' }
  from: { id: string; name: string }
  text: string
  images?: { bytes: Uint8Array; mime: string }[]
  context?: string
  replyTo?: string
  /** 群聊：这条消息 @ 了本账号（触发方式「被 @」、房间里的 @ 回复都靠它）；省略视为 false */
  mentionsMe?: boolean
  /**
   * 群聊：这条消息引用的是本账号发的消息。省略时宿主用 replyTo 对照本账号的投递记录自己判断；
   * 显式给出时以插件为准
   */
  repliesToMe?: boolean
  sentAt: number
}
export interface ChannelProviderIO {
  emit(message: ChannelInboundMessage): Promise<void>
  status(status: 'connecting' | 'online' | 'offline' | 'paused', reason?: string): void
  saveCursor(cursor: unknown): void
  setOwner(externalId: string | null): void
}
export interface ChannelLookup {
  provider: string
  accountId: string
  bindingId: string
  scope: 'private' | 'group'
  external: { chat: string; title: string }
  actors: { externalId: string; name: string; role: 'owner' | 'player' | 'blocked'; paired: boolean }[]
  ownerPresent: boolean
}
export interface ExtensionChannels {
  lookup(chatId: string): ChannelLookup | null
  lookupAll(chatId: string): ChannelLookup[]
  registerProvider(definition: ChannelProviderDefinition): { unregister(): void }
  ensureAccount(
    providerId: string,
    options: { name: string; characterId?: string; groupId?: string },
  ): Promise<{ accountId: string; characterFollowed: boolean }>
  /**
   * 把托管账号上的一个外部私聊位置直接绑定到已有会话，跳过新位置批准。
   * 幂等：已绑在这个会话直接返回；绑在别的会话就改绑过来。不改主渠道设置。目前只支持私聊
   */
  bind(
    providerId: string,
    options: { chat: { id: string; title: string; scope?: 'private' | 'group' }; chatId: string },
  ): { bindingId: string }
  /** 停用仍指向指定会话的主人私聊绑定，并撤销账号的旧主人身份。 */
  releaseOwnerBinding?(providerId: string, options: { externalId: string; chatId: string }): void
}
export class ChannelSendError extends Error {
  readonly name = 'ChannelSendError'
  readonly retryAfterMs?: number
  constructor(
    readonly kind: 'not-sent' | 'unknown',
    readonly code: string,
    options?: { retryAfterMs?: number },
  ) {
    super(code)
    this.retryAfterMs = options?.retryAfterMs
  }
}
export class ChannelProviderStoppedError extends Error {
  readonly name = 'ChannelProviderStoppedError'
  constructor() {
    super('Channel provider stopped')
  }
}
