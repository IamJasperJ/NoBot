export const pluginErrors = {
  PLUGIN_HISTORY_LIMIT: [
    '插件要读取的回复过多，请缩小范围。',
    'Too many matching replies for this plugin. Narrow the selection.',
  ],
  PLUGIN_ACCESS_DENIED: ['插件未获授权或授权已过期。', 'Permission denied or expired.'],
  PLUGIN_DATA_INVALID: ['当前会话不支持这项操作。', 'Operation unavailable for this chat.'],
  PLUGIN_RESOURCE_FAILED: ['插件资源操作失败。', 'Plugin resource operation failed.'],
  PLUGIN_SOURCE_UNAVAILABLE: ['所选来源没有可用内容。', 'No content is available for this source.'],
  PLUGIN_REWRITE_FAILED: [
    '模型未能处理本次输入。请检查连接后重试。',
    'The model could not process this input. Check the connection and try again.',
  ],
} as const
