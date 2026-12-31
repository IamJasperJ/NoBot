// Apply each phase in this order. Chat-local rules have no corresponding external script collection.
export const regexOrder = ['global', 'chat', 'preset', 'card'] as const
