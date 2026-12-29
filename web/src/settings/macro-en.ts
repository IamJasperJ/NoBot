export const macroEn = {
  '使用当前浏览器的窄屏布局状态及已加载的首条可见消息序号。没有浏览器信息时保留原文。':
    'Uses this browser’s compact layout and the first loaded visible message index. Macros stay literal without browser context.',
  宏浏览器: 'Macro browser',
  搜索宏: 'Search macros',
  按宏名称或分类搜索: 'Search macro names or categories',
  宏列表: 'Macro list',
  选择一个宏示例: 'Choose an example',
  宏模板: 'Macro template',
  模拟输入: 'Sample input',
  角色与人设: 'Characters and personas',
  当前剧情: 'Current story',
  生成参数: 'Generation parameters',
  日期与时间: 'Date and time',
  文本与随机: 'Text and random choices',
  条件判断: 'Conditions',
  '账号变量（只读）': 'Account variables (read-only)',
  '账号变量在本账号的会话间共享。模板只能读取，不能写入。':
    'These variables are shared across chats in your account. Templates have read-only access.',
  仅限已授权的预设: 'Authorized presets only',
  已复制宏: 'Macro copied',
  复制宏: 'Copy macro',
  预览宏: 'Preview macros',
  预览发言角色: 'Preview as',
  宏结果: 'Macro result',
  展开结果为空: 'Empty result',
  '无法访问剪贴板，请手动复制。': 'Clipboard access denied. Copy the template manually.',
  '请先打开会话。': 'Open a chat first.',
  '打开会话后可预览。': 'Open a chat to preview macros.',
  '预览只读取当前会话和已保存的人设，不调用模型或插件，也不执行写入。':
    'Preview reads the current chat and saved profile. It does not call models, plugins or perform writes.',
  '备选序号从 1 开始。只统计当前分支末条回复中同一角色的可见备选。':
    'Swipe numbers start at 1 and count the same speaker’s visible alternatives for the current branch tip.',
  '预览读取当前分支最近一次成功生成的记录。生成时使用本次触发类型。':
    'Preview reads the latest successful generation on this branch. A live request uses its own trigger.',
  '可见消息从 0 编号。发送前的提示词可包含本轮输入，预览只读取已保存的历史。':
    'Visible messages start at 0. Generation may include the current input. Preview reads saved history.',
  '变量写入只在已授权的预设块中生效。这里不执行写入，不读取角色私有变量。':
    'Writes require authorized prompt blocks. Preview neither writes variables nor reads private ones.',
  'original 引用被角色卡覆盖的原提示词，outlet 插入已激活的同名世界书出口。请在提示词预览中检查。':
    'Check original prompt overrides and activated worldbook outlets in the prompt preview.',
  '时间宏按服务端时钟展开。剧情时间使用 {{storyTime}}。':
    'Time macros use the server clock. Use {{storyTime}} for story time.',
  '0 为主开场白，1 为第一个备选。': '0 selects the main greeting. 1 selects the first alternative.',
  'pick 在同一会话和模板位置保持稳定，random 可随轮次变化。':
    'pick stays stable for this template position and chat. random can change each turn.',
}
