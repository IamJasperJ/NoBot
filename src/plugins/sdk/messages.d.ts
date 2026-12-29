type MessageRole = 'system' | 'user' | 'assistant'
type MessageFields = Record<string, any>
type MessageHeader = { message_id: number; role: MessageRole; name: string; is_hidden: boolean }
export type ChatMessage = MessageHeader & { message: string; data: MessageFields; extra: MessageFields }
export type ChatMessageSwiped = MessageHeader & {
  swipe_id: number
  swipes: string[]
  swipes_data: MessageFields[]
  swipes_info: MessageFields[]
}
type Filters = { role?: 'all' | MessageRole; hide_state?: 'all' | 'hidden' | 'unhidden' }
export type GetChatMessagesOption = Filters & { include_swipes?: boolean }
export type SetChatMessagesOption = { refresh?: 'none' | 'affected' | 'all' }
export type CreateChatMessagesOption = SetChatMessagesOption & {
  insert_at?: number | 'end'
  insert_before?: number | 'end'
}
export type ChatMessageCreating = Pick<ChatMessage, 'role' | 'message'> &
  Partial<Omit<ChatMessage, 'message_id' | 'role' | 'message'>>
type Edit = { message_id: number } & (Partial<ChatMessage> | Partial<ChatMessageSwiped>)

export interface MessageApi {
  getLastMessageId(): number
  getChatMessages(range: string | number, options?: Filters & { include_swipes?: false }): ChatMessage[]
  getChatMessages(range: string | number, options?: Filters & { include_swipes?: true }): ChatMessageSwiped[]
  getChatMessages(range: string | number, options?: GetChatMessagesOption): (ChatMessage | ChatMessageSwiped)[]
  setChatMessages(messages: Edit[], options?: SetChatMessagesOption): Promise<void>
  setChatMessage(message: string, id: number, options?: SetChatMessagesOption): Promise<void>
  createChatMessages(messages: ChatMessageCreating[], options?: CreateChatMessagesOption): Promise<void>
  deleteChatMessages(messageIds: number[], options?: SetChatMessagesOption): Promise<void>
}

export declare function messageApi(ctx: object): MessageApi
