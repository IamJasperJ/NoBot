export const accountErrors = {
  ACCOUNT_LOGIN_FAILED: ['账号或密码不正确，或账号已停用。', 'Incorrect username or password, or account disabled.'],
  ACCOUNT_INITIALIZED: ['管理员已创建，请登录。', 'The administrator already exists. Sign in instead.'],
  ACCOUNT_NAME_TAKEN: ['该用户名已被使用。', 'This username is already taken.'],
  ACCOUNT_INVALID: ['账号不存在或不能修改。', 'This account does not exist or cannot be changed.'],
  AUTH_THROTTLED: ['登录请求过多，请稍后重试。', 'Too many authentication attempts. Try again later.'],
  SESSION_EXPIRED: ['登录已失效，请重新登录。', 'Your session has expired. Sign in again.'],
  INVITATION_INVALID: ['邀请码无效、已使用或已过期。', 'The invitation is invalid, already used or expired.'],
  PRIVATE_ENDPOINT_FORBIDDEN: [
    '个人连接请使用公网 HTTPS 域名。内网模型请由管理员共享。',
    'Use a public HTTPS host for personal connections. Ask the administrator to publish private models.',
  ],
  SHARED_MODEL_UNAVAILABLE: [
    '此共享模型已不可用，请重新选择。',
    'The shared model is no longer available. Select a different model.',
  ],
  SHARED_MODEL_EXISTS: [
    '已经发布过该模型，或共享名称已被使用。',
    'The model is already published or its name is in use.',
  ],
  SHARED_ENDPOINT_IN_USE: ['请先取消此连接上的模型共享。', 'Unpublish the models on this connection first.'],
  PLUGIN_CAPABILITY_DENIED: [
    '插件需要当前隔离环境未提供的能力。',
    'The plugin requires a capability not available in the isolated runtime.',
  ],
} as const
