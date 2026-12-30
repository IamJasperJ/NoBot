import { type DataPermission, presetRunnerId } from '../../shared/plugins.ts'
import type { PluginHost } from './host.ts'

// 预设执行器沿用面板的账号开关、授权和隔离机制，未启用时不会执行导入的文本。
const additionalScopes = [
  ['draft', '请求静默生成草稿（每次确认）', ['generation.draft']],
  ['swipes', '读取和选择其他备选回复', ['messages.swipes']],
  ['documents', '读写世界、预设和公开消息变量', ['documents.read', 'documents.write']],
  ['character', '读写当前单聊的角色变量', ['characterVariables.read', 'characterVariables.write']],
  ['global', '读写账号全局变量', ['global.read', 'global.write']],
  ['globalRegex', '读写账号全局正则', ['globalRegex.read', 'globalRegex.write']],
  ['characterRegex', '读取并切换本会话的角色卡正则', ['characterRegex.read', 'characterRegex.write']],
  ['removal', '删除当前分支消息', ['messages.delete']],
] as const satisfies readonly (readonly [string, string, readonly DataPermission[]])[]

export function registerScripts(host: PluginHost) {
  return host.register(
    {
      id: presetRunnerId,
      name: 'NoBot Scripts',
      version: '1.0.0',
      apiVersion: 1,
      settings: additionalScopes.map(([key, label]) => ({ key, label, type: 'boolean', default: false })),
    },
    () => ({
      activate({ panel, config }) {
        panel({
          title: 'NoBot Scripts',
          presentation: 'floating',
          start: 'preset',
          fields: [],
          permissions: [
            ...additionalScopes.flatMap(([key, , scopes]) => (config[key] ? [...scopes] : [])),
            'storage.read',
            'storage.write',
            'messages.read',
            'messages.write',
            'prompt.inject',
            'variables.read',
            'variables.write',
            'books.read',
            'books.write',
            'preset.read',
            'preset.write',
            'regex.read',
            'regex.write',
          ],
          filters: ['prompt', 'injections'],
          events: [
            'page.changed',
            'editor.input',
            'editor.submit',
            'message.rendered',
            'panel.changed',
            'branch.changed',
            'generation.busy',
            'generation.started',
            'generation.stream',
            'generation.finished',
            'history.loaded',
          ],
          html: '<p role="alert" hidden></p><script>NoBot.runPreset()</script>',
        })
      },
    }),
    true,
  )
}
