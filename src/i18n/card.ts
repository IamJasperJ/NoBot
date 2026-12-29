export const cardErrors = {
  CARD_IMPORT_BUSY: ['正在处理其他角色卡，请稍后重试。', 'Other character cards are being processed. Try again later.'],
  CARD_DECODE_LIMIT: [
    '角色卡解析超时，请精简文件后重试。',
    'Character decoding timed out. Simplify the file and try again.',
  ],
  CARD_ARCHIVE_INVALID: [
    '角色卡压缩包无效，请检查格式、文件路径、重复文件及资源引用。',
    'Invalid card archive. Check the format, paths, duplicate entries and resource references.',
  ],
  CARD_ARCHIVE_LIMIT: [
    '角色卡解压内容过大或文件过多，最多 12 MiB、512 项。',
    'Card archives are limited to 12 MiB uncompressed and 512 entries.',
  ],
  CARD_YAML_INVALID: [
    'YAML 角色卡无效，仅支持单文档、安全标量及普通映射，不支持别名。',
    'Invalid YAML card. Use one document with safe scalars and mappings without aliases.',
  ],
} as const
