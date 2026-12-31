import { type FormEvent, useState } from 'react'
import type { ChatImportReport } from '../../../src/play/exchange.ts'
import { type PanelProps, request, useAction } from '../api.ts'
import { useT } from '../i18n.ts'
import { selection } from '../queries/resources.ts'
import { SessionCast, useNewSession } from './NewSession.tsx'

export function ImportChat(props: PanelProps) {
  const { world, open, busy } = props
  const t = useT()
  const { run, pending } = useAction(props, ...selection, 'roster')
  const session = useNewSession()
  const [file, choose] = useState<File>()
  const branches = world.rules.allowBranches
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!file || pending || busy) return
    const data = new FormData(e.currentTarget)
    const title = String(data.get('title') ?? '').trim() || undefined
    const swipes = branches && data.has('swipes')
    run(
      async () => {
        if (file.size > 12 * 1024 * 1024) throw new Error(t('文件过大。'))
        const bytes = await file.arrayBuffer()
        let history: string
        try {
          history = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        } catch {
          throw new Error(t('请使用 UTF-8 编码的 JSON 或 JSONL 文件。'))
        }
        if (history.length > 10_000_000) throw new Error(t('文件过大。'))
        return request<{ importReport: ChatImportReport }>(`/worlds/${world.world.id}/chats`, 'POST', {
          history,
          swipes,
          roster: session.roster,
          options: { ...session.options, title },
        })
      },
      ({
        importReport: {
          format,
          sessions,
          excluded,
          system,
          ambiguous,
          invalidDates,
          emptyMessages,
          emptySwipes,
          repairedSwipes,
          variables,
          injections,
          metadata,
          reasoning,
        },
      }) => {
        open(null)
        const details = [t('已导入为独立会话')]
        if (format) details.push(format)
        if (sessions) details.push(`${t('会话数量')} ${sessions}`)
        if (variables) details.push(`${t('会话变量')} ${variables}`)
        if (injections) details.push(`${t('注入记录（未启用）')} ${injections}`)
        if (metadata) details.push(`${t('消息附加字段')} ${metadata}`)
        if (reasoning) details.push(`${t('原文件推理文本')} ${reasoning}`)
        if (excluded) details.push(`${t('保留已排除的消息')} ${excluded}`)
        if (system) details.push(`${t('跳过系统、工具和批注记录')} ${system}`)
        if (ambiguous) details.push(`${t('跳过身份不明的隐藏记录')} ${ambiguous}`)
        if (emptyMessages) details.push(`${t('跳过空消息')} ${emptyMessages}`)
        if (emptySwipes) details.push(`${t('跳过空备选')} ${emptySwipes}`)
        if (repairedSwipes) details.push(`${t('已恢复备选选择')} ${repairedSwipes}`)
        if (invalidDates) details.push(`${t('无法识别的时间，已使用备选、消息或导入时间')} ${invalidDates}`)
        props.notify(
          details.join(' · '),
          system || ambiguous || invalidDates || emptyMessages || emptySwipes || repairedSwipes ? 'warning' : 'success',
        )
      },
    )
  }
  return (
    <form onSubmit={submit}>
      <fieldset className="stack" disabled={pending || busy}>
        <strong>{world.world.name}</strong>
        <small>{t('导入在当前世界创建独立会话。原聊天保持不变，媒体引用需要当前账号已有对应文件。')}</small>
        <small>
          {t('支持 JSONL、Chub、Ooba、Agnai、Kobold Lite、RisuAI 和 CAI Tools。多段历史将分别创建会话，最多 32 场。')}
        </small>
        <small>{t('隐藏的对话保留在聊天中，默认不发送给模型。系统通知、工具记录和批注不会导入。')}</small>
        <small>{t('会话变量可在对应分支修改。注入记录仅保存，不执行脚本。')}</small>
        <label className="field">
          {t('聊天记录文件')}
          <input
            required
            type="file"
            accept=".json,application/json,.jsonl,.ndjson,application/x-ndjson"
            onChange={(e) => choose(e.target.files?.[0])}
          />
        </label>
        <label className="field">
          {t('导入后的标题')}
          <input name="title" maxLength={120} placeholder={t('留空沿用文件标题')} />
        </label>
        {branches ? (
          <label>
            <input type="checkbox" name="swipes" defaultChecked />
            {t('同时导入备选回复')}
          </label>
        ) : (
          <small>{t('自建世界只导入选中的剧情。')}</small>
        )}
        <SessionCast session={session} world={world} />
        <small>{t('按姓名和身份匹配选中的成员。未匹配的消息保留原署名，不会自动创建角色卡。')}</small>
        <div className="row">
          <button type="button" onClick={() => open('chats')}>
            {t('返回会话管理')}
          </button>
          <button type="submit" className="primary" disabled={!file}>
            {t(pending ? '正在导入…' : '导入为新会话')}
          </button>
        </div>
      </fieldset>
    </form>
  )
}
