export const variableEn = {
  当前世界: 'Current world',
  全局共享: 'Global',
  当前世界的预设: 'Active preset in this world',
  单条消息: 'Single message',
  目标消息: 'Target message',
  当前末条消息: 'Current last message',
  '全局变量在所有世界间共享，请勿保存剧情私密信息。':
    'Shared across all worlds. Keep private story details out of global variables.',
  '只附着在选中的消息上。getmessagevar 读取当前末条消息。':
    'Attached only to this message. getmessagevar reads the current last message.',
  '此范围内的会话共享变量，不随分支回滚。':
    'Shared across chats in this scope. Changes persist across branch switches.',
  '结构化 JSON': 'Structured JSON',
  'JSON 格式无效或超过大小、层级限制。': 'Invalid JSON or size or depth limit exceeded.',
  '要从这个范围删除变量吗？': 'Remove this variable from this scope?',
  '该范围已有同名变量，请直接编辑原值。': 'This name is already in use. Edit the existing value instead.',
  '会话已变化，请取消后重新编辑。': 'The chat changed. Cancel and reopen the variable to edit it.',
  '请先打开会话，再编辑变量。': 'Open a chat to edit its variables.',
  刷新会话: 'Refresh chat',
  变量已更新: 'Variables updated',
  '变量跟随当前剧情分支。角色私有值仅供该角色使用。':
    'Variables follow the current branch. Only the selected character can use their private values.',
  变量范围: 'Scope',
  会话共享: 'Shared in this chat',
  角色私有: 'Private to character',
  变量名: 'Name',
  '可用文字、数字、点、短横线和下划线。': 'Use letters, digits, periods, hyphens and underscores.',
  变量值: 'Value',
  删除变量: 'Delete variable',
  '要从当前剧情分支中删除此变量吗？': 'Delete this variable from the current story branch?',
  添加变量: 'Add variable',
  允许已启用的预设提示块写入变量: 'Allow active preset prompts to write variables',
  '允许 AI 通过工具写入变量': 'Allow AI to write variables using a tool',
  '授权适用于本会话的所有分支。仅成功的回复会提交变更。':
    'These permissions apply to all branches of this chat. Only successful turns save changes.',
  '世界书中的 setvar 自动写入当前剧情分支。会话值优先，非默认世界可继承同名世界变量。':
    'Worldbook setvar writes to the current branch. Chat values override world defaults outside the default world.',
  模板宏和变量指令: 'Template macros and commands',
  '模板用 getvar 和 getprivate 读取共享值和私有值，开启写入后可用 setvar 和 setprivate。':
    'Use getvar or getprivate to read shared or private values. Enable writes to use setvar and setprivate.',
  '下方可执行 /setvar 或 /delvar。指定角色时在变量名前加 name="角色名"。普通对话不会执行指令。':
    'Run /setvar or /delvar here. Add name="Character" before the variable name to choose a character. Normal messages never run commands.',
  变量指令: 'Variable command',
  执行变量指令: 'Run variable command',
}
