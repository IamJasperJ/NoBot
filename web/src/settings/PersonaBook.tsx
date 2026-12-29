import type { BookLibrary } from '../../../src/lore/books.ts'
import { type PanelProps, request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'

type Choices = ReturnType<BookLibrary['personaChoices']>
type Choice = Choices[number]

function reference(book?: Choice) {
  return book ? { id: book.id, revision: book.revision } : null
}

export function usePersonaBook(props: PanelProps) {
  const t = useT()
  const confirm = useConfirm()
  const { pending, run } = useAction(props, 'books')
  const path = `/worlds/${props.world.world.id}/books/personas`
  async function change(persona: string, previous?: Choice, next?: Choice) {
    if (pending || props.busy || previous?.id === next?.id) return
    if (next && (previous || next.actors.length)) {
      const accepted = await confirm({
        title: `${t('绑定人设世界书')} · ${next.name}`,
        message: (
          <>
            {previous && (
              <p>
                {t('将解除原有绑定')} · {previous.name}
              </p>
            )}
            <p>{t('使用该人设时，本世界的所有对话角色都可读取符合可见性条件的条目。')}</p>
          </>
        ),
        confirmLabel: t('绑定人设世界书'),
      })
      if (!accepted) return
    }
    run(
      () => request(`${path}/${persona}`, 'PUT', { previous: reference(previous), next: reference(next) }),
      t('人设世界书已更新'),
    )
  }
  return { path, change, pending }
}

export function PersonaBook({ props, persona, disabled }: { props: PanelProps; persona: string; disabled: boolean }) {
  const t = useT()
  const { path, change, pending } = usePersonaBook(props)
  const { data, error, isFetching } = useData<Choices>(path)
  if (error) return <small role="alert">{error.message || t('无法加载世界书。')}</small>
  if (!data) return <small>{t('加载中…')}</small>
  const current = data.find((book) => book.personas.includes(persona))
  return (
    <label className="field">
      <strong>{t('人设世界书')}</strong>
      <select
        aria-label={t('人设世界书')}
        value={current?.id ?? ''}
        disabled={disabled || pending || isFetching || !data.length}
        onChange={(event) => {
          const next = data.find((book) => book.id === event.currentTarget.value)
          void change(persona, current, next)
        }}
      >
        <option value="">{t('不绑定世界书')}</option>
        {data.map((book) => (
          <option key={book.id} value={book.id}>
            {book.name}
          </option>
        ))}
      </select>
      <small>{t(data.length ? '每个人设在本世界可绑定一本书，切换人设后自动切换。' : '书库暂无世界书。')}</small>
    </label>
  )
}
