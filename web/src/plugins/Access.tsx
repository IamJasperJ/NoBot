import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import type { DataPermission, PluginView } from '../../../shared/plugins.ts'
import type { PanelProps, PanelSession } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import type { Resource } from '../queries/resources.ts'
import { connectPanel } from './client.ts'

const writes: Record<Extract<DataPermission, `${string}.write`>, Resource[]> = {
  'commands.write': ['chat', 'history', 'messages', 'variables'],
  'messages.write': ['chat', 'history', 'messages'],
  'context.write': ['chat'],
  'variables.write': ['variables', 'chat'],
  'documents.write': ['variables', 'chat'],
  'characterVariables.write': ['variables', 'chat'],
  'global.write': ['variables', 'chat'],
  'books.write': ['books'],
  'preset.write': ['presets', 'chat', 'regex'],
  'regex.write': ['regex', 'chat'],
  'characterRegex.write': ['regex', 'chat'],
  'globalRegex.write': ['regex', 'chat'],
  'storage.write': [],
}
const labels: Record<DataPermission, string> = {
  'generation.draft': '请求静默生成草稿（每次确认）',
  'prompt.inject': '注入提示词，配合命令权限可保存到会话',
  'messages.swipes': '读取当前分支的其他备选回复',
  'messages.delete': '删除当前分支的消息',
  'documents.read': '读取当前世界、预设和消息变量',
  'documents.write': '修改当前世界、预设和消息变量',
  'characterVariables.read': '读取当前会话的角色变量',
  'characterVariables.write': '修改当前会话的角色变量',
  'global.read': '读取账号全局变量',
  'global.write': '修改账号全局变量',
  'messages.read': '读取当前分支的公开对话',
  'context.read': '读取本插件在当前分支保存的上下文',
  'context.write': '保存或撤回用于替换早期对话的上下文',
  'commands.write': '运行已注册的命令并可恢复隐藏楼层',
  'messages.write': '修改当前分支的消息',
  'variables.read': '读取会话共享变量',
  'variables.write': '修改会话共享变量',
  'preset.read': '读取当前预设的提示词和采样参数',
  'preset.write': '修改共享预设（影响其他会话）',
  'regex.read': '读取当前预设正则',
  'regex.write': '切换本会话的预设正则',
  'characterRegex.read': '读取当前角色卡正则',
  'characterRegex.write': '切换本会话的角色卡正则',
  'globalRegex.read': '读取账号全局正则',
  'globalRegex.write': '修改账号全局正则',
  'books.read': '读取已绑定的公开世界书条目',
  'books.write': '编辑会话世界书条目、新建世界书及删除本插件独占的书',
  'storage.read': '读取本插件的世界变量',
  'storage.write': '修改本插件的世界变量',
}

export function Access({
  requested,
  choose,
}: {
  requested: DataPermission[]
  choose: (keys: DataPermission[]) => void
}) {
  const t = useT()
  const [selected, set] = useState<DataPermission[]>([])
  return (
    <div className="stack">
      <small>{t('按需授权，仅本次会话有效。写入前会单独确认。')}</small>
      {requested.map((op) => (
        <label key={op}>
          <input
            type="checkbox"
            checked={selected.includes(op)}
            onChange={(e) => {
              const next = e.target.checked ? [...selected, op] : selected.filter((key) => key !== op)
              set(next)
              choose(next)
            }}
          />
          {t(labels[op])}
        </label>
      ))}
    </div>
  )
}

export function useAccess(
  session: PanelSession | undefined,
  plugin: PluginView,
  props: PanelProps,
  port: MessagePort | undefined,
  restart: () => void,
) {
  const ask = useConfirm()
  const t = useT()
  const active = useRef<ReturnType<typeof connectPanel> | null>(null)
  const refresh = useEffectEvent((op: DataPermission) =>
    props.refresh(op in writes ? writes[op as keyof typeof writes] : []),
  )
  const report = useEffectEvent((error: unknown) => props.onError(error))
  useLayoutEffect(() => {
    if (!port || !session?.chat || !props.chat || session.chat !== props.chat.cursor.id) return
    const client = connectPanel(port, session, plugin, props.chat, {
      t,
      refresh,
      report,
      restart,
      confirm: (op, args, profiles) =>
        ask({
          title: `${plugin.name} · ${t(labels[op])}`,
          message: (
            <>
              {op === 'generation.draft' && (
                <p>
                  {t(
                    '将调用当前模型，可能产生费用。上下文模式会附带当前分支、预设、公开角色资料和世界书。原始模式仅发送指定消息。结果只返回给此插件。',
                  )}
                </p>
              )}
              <pre className="plugin-changes">{JSON.stringify(args, null, 2)}</pre>
              {profiles && props.world.rules.isDefault && (
                <label>
                  <input type="checkbox" onChange={(event) => profiles(event.target.checked)} />
                  {t('本次允许模型使用完整角色、人设和关联世界书。插件可能从回复中读到私密内容。')}
                </label>
              )}
            </>
          ),
          confirmLabel: t(op === 'generation.draft' ? '允许本次生成' : '允许本次修改'),
        }),
    })
    active.current = client
    return () => {
      active.current = null
      client.close()
    }
  }, [port, session?.key, plugin.id, props.chat?.cursor.id])
  return useEffectEvent((port: MessagePort, data: unknown) => {
    if (active.current) return active.current.receive(data)
    if (data && typeof data === 'object' && 'id' in data)
      port.postMessage({ type: 'result', id: data.id, error: t('插件数据访问被拒绝。') })
  })
}
