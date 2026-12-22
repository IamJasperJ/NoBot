import type { CheckInput } from '@nobot/core/stage'
import { getRuleSystem } from '@nobot/core/stage'
import { HttpError } from '../../errors'
import { t } from '../../i18n'
import { computeVars, getChatRow, loadPath } from '../chat-reader'
import { createActorResolver, resolveWho, stageMembers } from '../generation/cast'
import { initialVars, resolvePlayPreset } from '../generation/stage'

export function chatRules(chatId: string) {
  const { data } = resolvePlayPreset(chatId)
  return data.directives.enabled ? getRuleSystem(data.trpg.ruleSystem) : null
}

export { resolveWho } from '../generation/cast'

export function performCheck(
  chatId: string,
  input: Omit<CheckInput, 'who'> & { who?: string },
  vars?: Record<string, unknown>,
  random: () => number = Math.random,
  actorOverride?: ReturnType<typeof resolveWho>,
) {
  const rules = chatRules(chatId)
  if (!rules) throw new HttpError(400, 'TRPG_DISABLED', t('当前会话未启用受支持的跑团规则'))
  const actor = actorOverride ?? resolveWho(chatId, input.who)
  const current = vars ?? computeVars(loadPath(getChatRow(chatId).activeLeafId), initialVars(chatId).vars)
  const result = rules.check(
    { ...input, who: actor.prefix },
    actor.sheet,
    current,
    { crit: resolvePlayPreset(chatId).data.trpg.critRules },
    random,
  )
  return { ...result, who: actor.name }
}

/** 提示词只读摘要，不改变属性卡或会话变量。 */
export function describeParty(chatId: string, vars: Record<string, unknown>) {
  const rules = chatRules(chatId)
  if (!rules) return ''
  const members = stageMembers(chatId)
  const actorFor = createActorResolver(chatId, members)
  return ['player', ...members.map((row) => row.name)]
    .map(actorFor)
    .filter((actor) => actor.sheet !== null)
    .map((actor) => rules.describe(actor.prefix, actor.sheet!, vars))
    .join('\n\n')
}
