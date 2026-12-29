export const loreErrors = {
  INVALID_LORE_FILE: [
    '世界书文件无效。请选择 JSON 或包含 naidata 的 NovelAI PNG。',
    'Invalid worldbook. Choose a JSON file or NovelAI PNG with naidata.',
  ],
  INVALID_LORE_MAPPING: [
    '映射目标不属于当前世界，或同一来源被重复映射。',
    'A mapping target is outside this world or a source was mapped more than once.',
  ],
} as const
