import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { type Chat, chatPath, request } from '../api.ts'
import { useT } from '../i18n.ts'
import { browserContext } from '../macro-view.ts'
import { Drawer } from './controls.tsx'

const catalog = [
  [
    '角色与人设',
    [
      'user',
      'char',
      'persona',
      'group',
      'groupNotMuted',
      'notChar',
      'charIfNotGroup',
      'charDescription',
      'description',
      'charPersonality',
      'personality',
      'charScenario',
      'scenario',
      'charPrompt',
      'charInstruction',
      'charFirstMessage',
      'greeting::1',
      'charVersion',
      'version',
      'char_version',
      'mesExamplesRaw',
      'mesExamples',
      'charCreatorNotes',
      'creatorNotes',
      'charDepthPrompt',
    ],
  ],
  [
    '当前剧情',
    [
      'lastMessage',
      'lastUserMessage',
      'lastCharMessage',
      'lastMessageId',
      'allChatRange',
      'currentSwipeId',
      'lastSwipeId',
      'firstIncludedMessageId',
      'firstDisplayedMessageId',
      'isMobile',
      'lastGenerationType',
      'world',
      'location',
      'storyTime',
    ],
  ],
  [
    '生成参数',
    [
      'model',
      'input',
      'maxContext',
      'maxContextTokens',
      'maxPrompt',
      'maxPromptTokens',
      'maxResponse',
      'maxResponseTokens',
      'original',
      'outlet::notes',
    ],
  ],
  [
    '日期与时间',
    [
      'date',
      'time',
      'time::UTC+8',
      'time_UTC+8',
      'weekday',
      'isoDate',
      'isoTime',
      'datetimeformat::YYYY-MM-DD HH:mm:ss',
      'timeDiff::2026-12-15::2026-12-12',
      'idleDuration',
    ],
  ],
  [
    '文本与随机',
    [
      'space::2',
      'newline',
      'trim',
      'noop',
      '// comment',
      'reverse::{{char}}',
      'upper::abc',
      'lower::ABC',
      'length::{{user}}',
      'roll::2d6+1',
      'pick::A::B',
      'random::A::B',
    ],
  ],
  [
    '条件判断',
    [
      'if user}}{{user}}{{else}}—{{/if',
      'if {{.score >= 3}}}}A{{else}}B{{/if',
      'eq::A::B',
      'contains::ABC::B',
      'startsWith::ABC::A',
      'endsWith::ABC::C',
      'not::false',
      'and::true::true',
      'or::false::true',
    ],
  ],
  [
    '会话变量',
    [
      'getvar::score',
      'hasvar::score',
      'varexists::score',
      'getvarkey::bag::key',
      'getvarindex::items::0',
      '.score',
      '.score ?? 0',
      '.score || 0',
    ],
  ],
  [
    '账号变量（只读）',
    [
      'getglobalvar::hero',
      'hasglobalvar::hero',
      'globalvarexists::hero',
      'getglobalvarkey::hero::hp',
      'getglobalvarindex::items::0',
      '$hero',
      '$score ?? 0',
      '$score || 5',
    ],
  ],
  [
    '仅限已授权的预设',
    [
      'setvar::score::1',
      'addvar::score::2',
      'incvar::score',
      'decvar::score',
      'deletevar::score',
      'flushvar::score',
      'setvarkey::bag::key::value',
      'setvarindex::items::0::value',
      'getprivate::score',
      'setprivate::score::1',
      '.score++',
      '.score = 2',
    ],
  ],
] as const

const tips = [
  [/\{\{\s*(?:\$|(?:get|has)globalvar|globalvarexists)/i, '账号变量在本账号的会话间共享。模板只能读取，不能写入。'],
  [
    /\{\{\s*(?:isMobile|firstDisplayedMessageId)\b/i,
    '使用当前浏览器的窄屏布局状态及已加载的首条可见消息序号。没有浏览器信息时保留原文。',
  ],
  [/\{\{\s*(?:currentSwipeId|lastSwipeId)\b/i, '备选序号从 1 开始。只统计当前分支末条回复中同一角色的可见备选。'],
  [
    /\{\{\s*(?:lastGenerationType|firstIncludedMessageId)\b/i,
    '预览读取当前分支最近一次成功生成的记录。生成时使用本次触发类型。',
  ],
  [
    /\{\{\s*(?:last\w*Message|allChatRange|lastMessageId)\b/i,
    '可见消息从 0 编号。发送前的提示词可包含本轮输入，预览只读取已保存的历史。',
  ],
  [
    /\{\{\s*(?:set(?:var|private)|addvar|incvar|decvar|deletevar|flushvar|getprivate|\.\w+\s*(?:\+\+|--|=[^=]))/i,
    '变量写入只在已授权的预设块中生效。这里不执行写入，不读取角色私有变量。',
  ],
  [
    /\{\{\s*(?:original|outlet)\b/i,
    'original 引用被角色卡覆盖的原提示词，outlet 插入已激活的同名世界书出口。请在提示词预览中检查。',
  ],
  [
    /\{\{\s*(?:date|time|weekday|isoDate|isoTime|datetimeformat|idleDuration|timeDiff)\b/i,
    '时间宏按服务端时钟展开。剧情时间使用 {{storyTime}}。',
  ],
  [/\{\{\s*(?:charFirstMessage|greeting)\b/i, '0 为主开场白，1 为第一个备选。'],
  [/\{\{\s*(?:pick|random)\b/i, 'pick 在同一会话和模板位置保持稳定，random 可随轮次变化。'],
] as const

type Result = { text: string; unsupported: string[] }

function Inspector({ chat }: { chat: Chat | null }) {
  const t = useT()
  const [filter, search] = useState('')
  const [text, edit] = useState('{{user}} · {{char}}')
  const [input, setInput] = useState('')
  const [target, choose] = useState('')
  const [notice, notify] = useState('')
  const actors = chat?.members.filter((m) => m.controller === 'ai') ?? []
  const preview = useMutation({
    gcTime: 0,
    mutationFn: async () => {
      if (!chat) throw new Error(t('请先打开会话。'))
      return request<Result>(`${chatPath(chat)}/macro-preview`, 'POST', {
        browser: browserContext(chat),
        revision: chat.cursor.revision,
        text,
        input,
        target: target || undefined,
      })
    },
  })
  const query = filter.trim().toLowerCase()
  const tip = tips.find(([pattern]) => pattern.test(text))
  const groups = catalog
    .map(([title, items]) => ({
      title: t(title),
      items: items.filter((item) => {
        return (
          !query ||
          item.toLowerCase().includes(query) ||
          title.includes(query) ||
          t(title).toLowerCase().includes(query)
        )
      }),
    }))
    .filter((g) => g.items.length)
  function update(value: string) {
    edit(value)
    notify('')
    preview.reset()
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      notify(t('已复制宏'))
    } catch {
      notify(t('无法访问剪贴板，请手动复制。'))
    }
  }
  return (
    <div className="stack">
      <input
        type="search"
        aria-label={t('搜索宏')}
        value={filter}
        placeholder={t('按宏名称或分类搜索')}
        onChange={(e) => search(e.target.value)}
      />
      <select aria-label={t('宏列表')} value="" onChange={(e) => update(e.target.value)}>
        <option value="" disabled>
          {groups.length ? t('选择一个宏示例') : t('没有匹配项')}
        </option>
        {groups.map(({ title, items }) => (
          <optgroup key={title} label={title}>
            {items.map((item) => {
              const code = `{{${item}}}`
              return (
                <option value={code} key={item}>
                  {code}
                </option>
              )
            })}
          </optgroup>
        ))}
      </select>
      {actors.length > 1 && (
        <label className="field">
          {t('预览发言角色')}
          <select
            value={target || actors[0]?.id}
            onChange={(e) => {
              choose(e.target.value)
              preview.reset()
            }}
          >
            {actors.map((a) => (
              <option key={a.id} value={a.id}>
                {a.data.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <textarea
        rows={3}
        maxLength={40000}
        aria-label={t('宏模板')}
        value={text}
        onChange={(e) => update(e.target.value)}
      />
      {/\{\{\s*input\s*\}\}/i.test(text) && (
        <input
          type="text"
          maxLength={40000}
          aria-label={t('模拟输入')}
          placeholder={t('模拟输入')}
          value={input}
          onChange={(e) => {
            setInput(e.target.value)
            preview.reset()
          }}
        />
      )}
      <div className="spread">
        <button type="button" disabled={!text} onClick={() => void copy()}>
          {t('复制宏')}
        </button>
        <button type="button" disabled={!chat || !text || preview.isPending} onClick={() => preview.mutate()}>
          {t('预览宏')}
        </button>
      </div>
      {notice && <small role="status">{notice}</small>}
      {!chat && <small>{t('打开会话后可预览。')}</small>}
      {preview.isError && <small role="alert">{preview.error.message || t('读取失败，请重试。')}</small>}
      {preview.data && (
        <>
          <textarea rows={4} readOnly aria-label={t('宏结果')} value={preview.data.text} />
          {!preview.data.text && <small>{t('展开结果为空')}</small>}
          {preview.data.unsupported.length > 0 && (
            <small>
              {t('未解析宏')} · {preview.data.unsupported.join(', ')}
            </small>
          )}
        </>
      )}
      <small>{t('预览只读取当前会话和已保存的人设，不调用模型或插件，也不执行写入。')}</small>
      {tip && <small>{t(tip[1])}</small>}
    </div>
  )
}

export function MacroBrowser({ chat }: { chat: Chat | null }) {
  const t = useT()
  return (
    <Drawer title={t('宏浏览器')}>
      <Inspector key={`${chat?.cursor.id}/${chat?.cursor.revision}`} chat={chat} />
    </Drawer>
  )
}
