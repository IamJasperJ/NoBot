import { useState } from 'react'
import { groupGeneration } from '../../../shared/group.ts'
import type { World } from '../api.ts'
import { useT } from '../i18n.ts'
import { GroupMembers, type GroupPlan } from './GroupMembers.tsx'

// An omitted player follows character and account bindings. Explicit null starts without a persona.
export function useNewSession() {
  const [plan, change] = useState<GroupPlan>(() => ({
    actors: [],
    muted: [],
    generation: groupGeneration.parse({}),
    mode: 'natural',
    allowSelfReplies: false,
  }))
  const [player, bind] = useState<string | undefined | null>()
  const { actors, muted, generation, mode, allowSelfReplies } = plan
  return {
    plan,
    change,
    player,
    bind,
    roster: { actors, muted, player },
    options: actors.length > 1 ? { mode, allowSelfReplies, groupGeneration: generation } : {},
  }
}
export function SessionCast({ world, session }: { world: World; session: ReturnType<typeof useNewSession> }) {
  const t = useT()
  const { player, bind, plan, change } = session
  return (
    <details>
      <summary>
        {t('角色与人设')} · {plan.actors.length}
      </summary>
      <div className="stack">
        <label className="field">
          {t('玩家人设')}
          <select
            value={player === null ? 'none' : (player ?? '')}
            onChange={(e) => bind(e.target.value === 'none' ? null : e.target.value || undefined)}
          >
            <option value="">{t('沿用人设绑定')}</option>
            <option value="none">{t('不使用人设')}</option>
            {world.cast
              .filter((p) => !plan.actors.includes(p.id))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
        </label>
        <GroupMembers value={plan} change={change} world={world} playerId={player} />
      </div>
    </details>
  )
}
