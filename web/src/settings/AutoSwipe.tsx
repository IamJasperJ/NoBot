import { type AutoSwipe, autoSwipe } from '../../../shared/auto-swipe.ts'
import type { Look } from '../appearance.ts'
import { useT } from '../i18n.ts'
import { Amount, Drawer, Toggle } from './controls.tsx'

export function AutoSwipeSettings({ look }: { look: Look }) {
  const t = useT()
  const settings = look.value.autoSwipe
  const update = (patch: Partial<AutoSwipe>) => {
    const next = autoSwipe.safeParse({ ...settings, ...patch })
    if (next.success) look.change({ autoSwipe: next.data })
  }
  return (
    <Drawer title={t('自动切换备选')}>
      <Toggle label={t('启用自动切换备选')} value={settings.enabled} change={(enabled) => update({ enabled })} />
      <small>
        {t(
          '仅对本设备普通单聊的单候选回复生效。命中规则后保留原回复并再次请求模型，可能产生额外费用。停止或失败时不再生成。',
        )}
      </small>
      <Amount
        label={t('最短回复字数')}
        value={settings.minimum}
        max={80000}
        change={(minimum) => update({ minimum })}
      />
      <label className="field">
        {t('黑名单词语')}
        <textarea
          rows={3}
          maxLength={1024}
          value={settings.blacklist}
          onChange={(e) => update({ blacklist: e.target.value })}
        />
      </label>
      <small>{t('逗号或换行分隔，按完整单词匹配，忽略大小写，重复出现会累计。阈值为 0 时不检查词语。')}</small>
      <Amount
        label={t('命中次数阈值')}
        value={settings.threshold}
        max={1000}
        change={(threshold) => update({ threshold })}
      />
      <Amount
        label={t('每轮最多追加次数')}
        value={settings.limit}
        min={1}
        max={5}
        change={(limit) => update({ limit })}
      />
    </Drawer>
  )
}
