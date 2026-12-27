import type { IconDefinition } from '@fortawesome/free-solid-svg-icons'
import { Icon, IconButton } from '../IconButton.tsx'
import { usePopup } from './usePopup.ts'

export type Action = {
  label: string
  icon: IconDefinition
  run: () => void
  disabled?: boolean
  separator?: boolean
  showLabel?: boolean
  heading?: string
  key?: string
}

type Props = {
  label: string
  icon: IconDefinition
  inline?: boolean
  size?: number
  title?: string
  hint?: string
  actions: () => (Action | false | undefined)[]
}

export function ActionList({ label, icon, inline, size, title, hint, actions }: Props) {
  const { id, root, trigger, expanded, expand } = usePopup(inline ? 'both' : 'vertical')
  return (
    <div className={inline ? 'message-list' : 'composer-list'} ref={root}>
      <IconButton
        ref={trigger}
        label={label}
        icon={icon}
        size={size ?? (inline ? 15 : 28.5)}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={() => expand(!expanded)}
      />
      {expanded && (
        <div className={inline ? 'message-commands' : 'composer-choices'}>
          {title && <strong>{title}</strong>}
          <ul aria-label={label} id={id}>
            {actions().map(
              (item) =>
                item && (
                  <li key={item.key ?? item.label} className={item.separator ? 'separate' : undefined}>
                    {item.heading && <small>{item.heading}</small>}
                    <button
                      type="button"
                      className={inline && !item.showLabel ? 'icon' : 'list-item'}
                      title={inline ? item.label : undefined}
                      aria-label={item.label}
                      disabled={item.disabled}
                      onClick={() => {
                        expand(false)
                        trigger.current?.focus()
                        item.run()
                      }}
                    >
                      <Icon icon={item.icon} size={inline ? 15 : 16.5} />
                      {(!inline || item.showLabel) && item.label}
                    </button>
                  </li>
                ),
            )}
          </ul>
          {hint && <small>{hint}</small>}
        </div>
      )}
    </div>
  )
}
