import { faPaperclip, faXmark } from '@fortawesome/free-solid-svg-icons'
import { useRef, useState } from 'react'
import {
  type FileChange,
  type FileSummary,
  maxTextBytes,
  maxTextFiles,
  type TextFile,
  textFiles,
} from '../../../shared/text-files.ts'
import { type Chat, chatPath, type PanelProps, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import type { DraftBuffer } from './drafts.ts'
import { Sheet } from './Sheet.tsx'

export function useTextFiles(buffer: DraftBuffer, files: TextFile[] | undefined, notify: PanelProps['notify']) {
  const t = useT()
  const picker = useRef<HTMLInputElement>(null)
  const [reading, setReading] = useState(false)
  function change(next: TextFile[]) {
    const { text, mode, images } = buffer.visible()
    buffer.write(text, mode, images, next)
  }
  async function add(input: HTMLInputElement) {
    const selected = Array.from(input.files ?? [])
    input.value = ''
    if (!selected.length) return
    setReading(true)
    try {
      if (
        selected.length + (files?.length ?? 0) > maxTextFiles ||
        selected.reduce((n, f) => n + f.size, 0) > maxTextBytes
      )
        throw new Error('Text attachment limit exceeded')
      const decoder = new TextDecoder('utf-8', { fatal: true })
      const loaded = await Promise.all(
        selected.map(async (f) => ({ name: f.name, text: decoder.decode(await f.arrayBuffer()) })),
      )
      change(textFiles.parse([...(files ?? []), ...loaded]))
    } catch {
      notify(t('请选择非空 UTF-8 TXT 或 Markdown 文件，每条消息最多 4 份，合计不超过 128 KiB。'), 'warning')
    } finally {
      setReading(false)
    }
  }
  const tray = files?.map((file, index) => (
    <span className="text-file" key={index}>
      {file.name}
      <IconButton
        icon={faXmark}
        label={`${t('移除附件')} ${file.name}`}
        disabled={reading}
        onClick={() => change(files.filter((_, i) => i !== index))}
      />
    </span>
  ))
  const button = (disabled: boolean) => (
    <>
      <input
        type="file"
        hidden
        multiple
        accept=".txt,.md,.markdown"
        ref={picker}
        onChange={(e) => void add(e.currentTarget)}
      />
      <IconButton
        icon={faPaperclip}
        label={t('添加文本附件')}
        disabled={disabled || reading || files?.length === maxTextFiles}
        onClick={() => picker.current?.click()}
      />
    </>
  )
  return { button, tray, reading }
}

function download({ name, text }: TextFile) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export function Attachments({
  chat,
  id,
  files,
  disabled,
  change,
}: {
  chat: Chat
  id: number
  files: FileSummary[]
  disabled: boolean
  change: (edit: FileChange) => void
}) {
  const t = useT()
  const confirm = useConfirm()
  const [selected, select] = useState<number>()
  const { data, error } = useData<TextFile>(
    selected === undefined
      ? null
      : `${chatPath(chat)}/messages/${id}/files/${selected}?revision=${chat.cursor.revision}`,
  )
  async function remove(index: number, file: FileSummary) {
    if (
      await confirm({
        title: t('移除附件'),
        message: `${file.name}\n${t('所有共用这条消息的分支都会受到影响。')}`,
        confirmLabel: t('确认删除'),
        danger: true,
      })
    )
      change({ index, action: 'remove' })
  }
  return (
    <div className="text-files">
      {files.map((file, index) => (
        <div className="text-file" key={index}>
          <button type="button" onClick={() => select(index)}>
            {file.name} · {file.bytes} B
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => change({ index, action: file.excluded ? 'include' : 'exclude' })}
          >
            {t(file.excluded ? '恢复附件到上下文' : '从上下文排除附件')}
          </button>
          <IconButton
            icon={faXmark}
            label={`${t('移除附件')} ${file.name}`}
            disabled={disabled}
            onClick={() => void remove(index, file)}
          />
        </div>
      ))}
      {selected !== undefined && files[selected] && (
        <Sheet title={files[selected].name} close={() => select(undefined)}>
          {data ? (
            <>
              <button type="button" onClick={() => download(data)}>
                {t('下载附件')}
              </button>
              <pre className="text-file-content">{data.text}</pre>
            </>
          ) : (
            <p>{error?.message ?? t('加载中…')}</p>
          )}
        </Sheet>
      )}
    </div>
  )
}
