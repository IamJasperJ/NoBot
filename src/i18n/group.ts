export const groupErrors = {
  GROUP_MISSING: ['当前世界找不到这个群组。', 'Group not found in this world.'],
  GROUP_CONFLICT: ['群组资料已更新，请重新打开。', 'The group has changed. Reopen it and try again.'],
  GROUP_TOO_SMALL: ['群组至少需要两位可用的 AI 角色。', 'A group needs at least two available AI characters.'],
  GROUP_ACTOR_UNAVAILABLE: [
    '群组中有不可用的角色，请替换或恢复后再试。',
    'Replace or restore unavailable group members before continuing.',
  ],
  GROUP_ALREADY_SAVED: ['此会话已属于一个群组。', 'This chat already belongs to a group.'],
} as const
