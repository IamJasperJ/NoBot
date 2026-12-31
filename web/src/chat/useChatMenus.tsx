import {
  faAddressBook,
  faAddressCard,
  faAsterisk,
  faBookmark,
  faBookOpen,
  faCodeBranch,
  faCopy,
  faEye,
  faEyeSlash,
  faFlag,
  faGear,
  faHashtag,
  faList,
  faListCheck,
  faMagnifyingGlass,
  faPanorama,
  faRepeat,
  faRotateLeft,
  faScissors,
  faSquarePollHorizontal,
  faTrashCan,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import type { Operation } from '../../../shared/generation.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import type { Chat, PanelProps } from '../api.ts'
import { useT } from '../i18n.ts'
import { line as glyph } from '../icons.ts'
import { ActionList } from './ActionList.tsx'
import type { ChatDialogState } from './ChatDialog.tsx'
import { canRetry, isReply } from './replies.ts'
import { replyUsage, usageHint } from './usage.ts'
import type { useChatPlugins } from './useChatPlugins.tsx'
import type { useTimeline } from './useTimeline.ts'

type Props = Pick<PanelProps, 'open' | 'select' | 'notify' | 'onError'> & {
  chat: Chat
  allow: boolean
  disabled: boolean
  setModal: (view: ChatDialogState) => void
  plugins: Pick<ReturnType<typeof useChatPlugins>, 'actions' | 'menu'>
  timeline: Pick<ReturnType<typeof useTimeline>, 'change' | 'removeMessages' | 'startSelection'>
  generate: (op: Operation) => void
  retry?: (mode: 'swipe' | 'regenerate') => void
  hasBackground: boolean
  background: () => void
}

export function useChatMenus({
  chat,
  allow,
  disabled,
  open,
  select,
  notify,
  onError,
  setModal,
  plugins,
  timeline,
  generate,
  retry,
  hasBackground,
  background,
}: Props) {
  const t = useT()
  const { leaf, revision } = chat.cursor
  const previous = chat.messages.at(-2)
  function more(item: VisibleMessage, model?: string) {
    const { info } = item
    return (
      <ActionList
        inline
        label={t('消息操作')}
        icon={glyph.more}
        size={18}
        hint={info ? [model, usageHint(t, replyUsage(info))].filter(Boolean).join(' · ') : undefined}
        actions={() => [
          item.kind !== 'comment' &&
            (!item.excluded ||
              !!item.content.trim() ||
              !!item.images?.length ||
              !!item.files?.some((f) => !f.excluded)) && {
              label: item.excluded ? t('恢复上下文') : t('从上下文排除'),
              icon: item.excluded ? faEyeSlash : faEye,
              disabled,
              run: () => void timeline.change(item.id, { excluded: !item.excluded }),
            },
          item.role === 'assistant' &&
            !!item.info &&
            !item.excluded && {
              label: t('查看生成详情'),
              icon: faSquarePollHorizontal,
              run: () => setModal({ kind: 'report', source: { messageId: item.id, line: item } }),
            },
          allow &&
            isReply(item) &&
            item.id !== leaf && {
              label: t('查看备选'),
              icon: faList,
              disabled,
              run: () => setModal({ kind: 'versions', id: item.id }),
            },
          canRetry(item, allow) &&
            item.id !== leaf && {
              label: t('从此处重新生成'),
              icon: faRepeat,
              disabled,
              run: () => generate({ type: 'retry', id: item.id, mode: 'regenerate' }),
            },
          {
            label: item.starred ? t('取消收藏') : t('收藏消息'),
            icon: faBookmark,
            disabled,
            run: () => void timeline.change(item.id, { starred: !item.starred }),
          },
          allow && {
            label: t('在此设置检查点'),
            icon: faFlag,
            disabled,
            run: () => setModal({ kind: 'checkpoints', id: item.id }),
          },
          allow && {
            label: t('从这里另开会话'),
            icon: faCodeBranch,
            disabled,
            run: () => setModal({ kind: 'fork', id: item.id, revision }),
          },
          !!item.content && {
            label: t('复制正文'),
            icon: faCopy,
            run: () => {
              if (navigator.clipboard)
                void navigator.clipboard
                  .writeText(item.content)
                  .then(() => notify(t('已复制')))
                  .catch(onError)
              else notify(t('此浏览器无法访问剪贴板。'), 'warning')
            },
          },
          ...(!item.excluded && item.kind !== 'comment' ? plugins.actions(item) : []),
          item.id === leaf &&
            isReply(item) &&
            previous?.kind === 'dialogue' &&
            previous.role === 'user' &&
            item.parentId === previous.id && {
              label: t('撤回本轮问答'),
              icon: faRotateLeft,
              disabled,
              run: () => timeline.removeMessages({ mode: 'turn', id: item.id, question: previous.id }),
            },
          {
            label: t('删除此消息'),
            icon: faTrashCan,
            disabled,
            run: () => timeline.removeMessages({ mode: 'messages', ids: [item.id] }),
          },
          {
            label: t('从此处删除后续剧情'),
            icon: faScissors,
            disabled,
            run: () => timeline.removeMessages({ mode: 'subtree', id: item.id }),
          },
        ]}
      />
    )
  }
  const menu = (
    <ActionList
      label={t('会话菜单')}
      icon={glyph.menu}
      size={19}
      title={chat.options.title}
      hint={t('草稿为空时，用左右键切换备选，上键编辑末条，Esc 停止生成。')}
      actions={() => [
        { label: t('搜索与收藏'), icon: faMagnifyingGlass, run: () => setModal({ kind: 'search' }) },
        {
          label: t('剧情摘要'),
          icon: faBookOpen,
          disabled: disabled || !leaf,
          run: () => setModal({ kind: 'summary' }),
        },
        hasBackground && { label: t('恢复默认背景'), icon: faPanorama, run: () => background() },
        allow && {
          label: t('剧情检查点'),
          icon: faFlag,
          disabled,
          run: () => setModal({ kind: 'checkpoints' }),
        },
        allow &&
          leaf !== null && {
            label: t('剧情分支'),
            icon: faCodeBranch,
            disabled,
            run: () => setModal({ kind: 'versions' }),
          },
        allow &&
          chat.members.some((m) => m.controller === 'ai') && {
            label: t('切换开场白'),
            icon: faBookOpen,
            disabled,
            run: () => setModal({ kind: 'greetings' }),
          },
        leaf !== null && {
          label: t('批量选择消息'),
          icon: faListCheck,
          disabled,
          run: timeline.startSelection,
        },
        { label: t('正则规则'), icon: faAsterisk, run: () => open('regex') },
        { label: t('会话变量'), icon: faHashtag, run: () => open('variables') },
        { label: t('历史会话'), icon: faAddressBook, separator: true, run: () => open('chats') },
        { label: t('角色管理'), icon: faAddressCard, run: () => open('cast') },
        { label: t('用户设置'), icon: faGear, run: () => open('prefs') },
        {
          label: t('退出对话'),
          icon: faXmark,
          disabled,
          run: () => void select(chat.cursor.worldId, null).catch(onError),
        },
        retry && {
          label: t('重新生成'),
          icon: faRepeat,
          separator: true,
          disabled,
          run: () => retry('regenerate'),
        },
        ...plugins.menu,
      ]}
    />
  )
  return { menu, more }
}
