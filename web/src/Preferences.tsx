import { faFileExport, faFileImport, faRotateLeft } from '@fortawesome/free-solid-svg-icons'
import { useRef, useState } from 'react'
import { AccountSettings } from './accounts/Account.tsx'
import { currentSession } from './accounts/session.ts'
import { type PanelProps, request, useAction } from './api.ts'
import { config, type Look, readingSpacing } from './appearance.ts'
import { IconButton } from './IconButton.tsx'
import { useT } from './i18n.ts'
import { Choice, Drawer, readJSON, saveJSON, Toggle } from './settings/controls.tsx'
import { Storage } from './settings/Storage.tsx'
import { TavernImport } from './settings/TavernImport.tsx'
import { ThemePicker } from './themes/ThemePicker.tsx'

const spacingPresets = { 紧凑排版: readingSpacing.compact, 舒展排版: readingSpacing.relaxed }
const paints = { text: '正文颜色', muted: '动作颜色', quote: '对白颜色', panel: '面板颜色' } as const
type Paint = keyof typeof paints
const portable = config.omit({ themeId: true, custom: true, wallpaper: true })
const local = portable.strict()
const ranges = {
  size: ['正文字号', 1],
  line: ['行距', 0.01],
  width: ['阅读栏宽', 1],
  spacing: ['段落间距', 1],
  portrait: ['头像大小', 1],
  opacity: ['阅读区不透明度', 1],
  blur: ['背景模糊', 1],
  shade: ['背景压暗', 1],
} as const
function Sliders({ look, fields }: { look: Look; fields: (keyof typeof ranges)[] }) {
  const t = useT()
  return (
    <div className="sliders">
      {fields.map((field) => {
        const [name, step] = ranges[field]
        const bounds = config.shape[field].unwrap()
        const value = Number(look.value[field].toFixed(2))
        return (
          <label key={field} className={field === 'width' ? 'desktop' : undefined}>
            {t(name)}
            <input
              type="range"
              aria-label={t(name)}
              min={bounds.minValue ?? undefined}
              max={bounds.maxValue ?? undefined}
              step={step}
              value={value}
              onChange={(e) => look.change({ [field]: e.target.valueAsNumber })}
            />
            <output>{value}</output>
          </label>
        )
      })}
    </div>
  )
}

function Palette({ look }: { look: Look }) {
  const t = useT()
  const { colors, colorScheme } = look.value
  const current = colors[colorScheme]
  const change = (value: typeof current) => look.change({ colors: { ...colors, [colorScheme]: value } })
  const [defaults] = useState(() => {
    const style = getComputedStyle(document.documentElement)
    return Object.fromEntries(Object.keys(paints).map((key) => [key, style.getPropertyValue(`--${key}`).trim()]))
  })
  return (
    <div className="stack">
      {(Object.keys(paints) as Paint[]).map((key) => (
        <label className="spread" key={key}>
          {t(paints[key])}
          <input
            type="color"
            value={current[key] ?? defaults[key]}
            onChange={(e) => change({ ...current, [key]: e.target.value })}
          />
        </label>
      ))}
      <button type="button" onClick={() => change({})}>
        {t('恢复主题颜色')}
      </button>
    </div>
  )
}

export function Preferences({ look, ...props }: PanelProps & { look: Look }) {
  const t = useT()
  const { value: v, change } = look
  const { run, pending } = useAction(props, 'app')
  const { settings } = props.app
  const [account, showAccount] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const [query, search] = useState('')
  const matches = (...keys: string[]) => keys.some((key) => t(key).toLowerCase().includes(query.trim().toLowerCase()))
  const migration = matches('数据管理', '从 SillyTavern 迁移', '备份 ZIP', '导入会话')
  const storage = matches('数据管理', '存储管理', '清理未引用的媒体', '图片', '音视频', '文本附件', '恢复版本数据')
  const theme = matches(
    'UI 主题',
    '自定义 CSS',
    '主题',
    '阅读栏宽',
    '正文字号',
    '行距',
    '段落间距',
    ...Object.keys(spacingPresets),
    '主题颜色',
    '背景模糊',
    '阅读区不透明度',
    ...Object.values(paints),
  )
  const people = matches(
    '角色显示',
    '显示头像',
    '圆形头像',
    '头像大小',
    '显示时间',
    '显示消息序号',
    '显示生成用量',
    '常显消息操作',
    '我的消息靠右',
    '预览',
  )
  const messages = matches(
    '聊天与消息',
    '输入与生成',
    '逐段显示回复',
    '跟随最新回复',
    '发送快捷键',
    '生成默认值',
    '历史消息上限',
    '最大回复',
    '温度',
  )
  const toggle = (
    key: 'avatars' | 'time' | 'rounded' | 'follow' | 'stream' | 'actions' | 'userRight' | 'ids' | 'tokens',
    label: string,
  ) => <Toggle label={label} value={v[key]} change={(next) => change({ [key]: next })} />
  async function importSettings(source: File) {
    const parsed = local.safeParse(await readJSON(source, t))
    if (!parsed.success) throw new Error(t('外观文件格式无效。'))
    change({ ...parsed.data, themeId: null })
  }
  return (
    <>
      <div className="row settings-search">
        <input
          type="search"
          aria-label={t('搜索设置')}
          placeholder={t('搜索设置')}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <button type="button" aria-expanded={account} aria-label={t('账号')} onClick={() => showAccount(!account)}>
          {t('账号')} · {currentSession()!.account.username}
        </button>
      </div>
      {account && <AccountSettings props={props} />}
      <details className="tavern-import" hidden={!migration}>
        <summary>{t('从 SillyTavern 迁移')}</summary>
        <TavernImport {...props} />
      </details>
      {storage && (
        <Drawer title={t('存储管理')}>
          <Storage {...props} />
        </Drawer>
      )}
      {!theme && !people && !messages && !migration && !storage && <small>{t('没有匹配的设置')}</small>}
      <div className="prefs-grid">
        <section className="stack" hidden={!theme}>
          <h3 className="standout spread">
            {t('UI 主题')}
            <span className="row">
              <IconButton icon={faFileImport} label={t('导入外观')} onClick={() => file.current?.click()} />
              <input
                hidden
                ref={file}
                type="file"
                accept=".json"
                aria-label={t('选择外观文件')}
                onChange={(e) => {
                  const source = e.target.files?.[0]
                  if (source) void importSettings(source).catch(props.onError)
                  e.target.value = ''
                }}
              />
              <IconButton
                icon={faFileExport}
                label={t('导出外观')}
                onClick={() => saveJSON('NoBot', portable.parse(v))}
              />
              <IconButton
                icon={faRotateLeft}
                label={t('恢复默认外观')}
                onClick={() => change({ ...local.parse({}), themeId: null })}
              />
            </span>
          </h3>
          <ThemePicker look={look} notify={props.notify} />
          <Drawer title={t('主题颜色')}>
            <Palette key={v.colorScheme} look={look} />
          </Drawer>
          <div className="row">
            {Object.entries(spacingPresets).map(([label, preset]) => (
              <button
                key={label}
                type="button"
                aria-pressed={v.line === preset.line && v.spacing === preset.spacing}
                onClick={() => change(preset)}
              >
                {t(label)}
              </button>
            ))}
          </div>
          <Sliders look={look} fields={['width', 'size', 'line', 'spacing', 'blur', 'opacity']} />
          <small>{t('阅读设置只保存在此设备。')}</small>
        </section>
        <section className="stack" hidden={!people}>
          <h3 className="standout">{t('角色显示')}</h3>
          <div className="toggles">
            {toggle('avatars', t('显示头像'))}
            {v.avatars && toggle('rounded', t('圆形头像'))}
            {toggle('time', t('显示时间'))}
            {toggle('ids', t('显示消息序号'))}
            {toggle('tokens', t('显示生成用量'))}
            {toggle('actions', t('常显消息操作'))}
            {toggle('userRight', t('我的消息靠右'))}
          </div>
          {v.avatars && <Sliders look={look} fields={['portrait']} />}
          <h3 className="standout">{t('预览')}</h3>
          <div className="prose specimen">
            <p>
              <em>{t('窗外下起了小雨。')}</em>
            </p>
            <p>
              <span className="spoken">{t('「明天见。」')}</span>
            </p>
          </div>
        </section>
        <section className="stack" hidden={!messages}>
          <h3 className="standout">{t('聊天与消息')}</h3>
          <div className="stack">
            <strong>{t('输入与生成')}</strong>
            <Choice
              label={t('发送快捷键')}
              value={v.enter}
              options={{ auto: '自动 · 手机回车换行', enter: 'Enter', modifier: 'Ctrl / ⌘ + Enter' }}
              change={(enter) => change({ enter })}
            />
            {toggle('stream', t('逐段显示回复'))}
            <small>{t('仅影响本设备的显示方式。流式请求请在「生成设置」中调整。')}</small>
            {toggle('follow', t('跟随最新回复'))}
          </div>
          <h3 className="standout">{t('生成默认值')}</h3>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              const form = new FormData(e.currentTarget)
              const num = (k: string) => (form.get(k) ? Number(form.get(k)) : null)
              run(
                () =>
                  request('/app-settings', 'PATCH', {
                    historyLimit: num('historyLimit'),
                    temperature: num('temperature'),
                    maxTokens: num('maxTokens'),
                  }),
                t('默认值已保存'),
              )
            }}
          >
            <label className="field">
              {t('历史消息上限')}
              <input
                type="number"
                name="historyLimit"
                min={4}
                max={500}
                defaultValue={settings.historyLimit ?? ''}
                placeholder={t('按上下文预算自动加载')}
              />
            </label>
            <label className="field">
              {t('最大回复')}
              <input
                type="number"
                name="maxTokens"
                placeholder={t('自动')}
                min={128}
                max={65536}
                defaultValue={settings.maxTokens ?? ''}
              />
            </label>
            <label className="field">
              {t('温度')}
              <input
                type="number"
                name="temperature"
                placeholder={t('自动')}
                min={0}
                max={2}
                step="any"
                defaultValue={settings.temperature ?? ''}
              />
            </label>
            <small>{t('预设中的参数优先。历史条数不影响已保存的消息。')}</small>
            <button className="primary" disabled={pending || props.busy} type="submit">
              {t('保存默认值')}
            </button>
          </form>
        </section>
      </div>
    </>
  )
}

export function Backgrounds({ look, onError }: { look: Look; onError: PanelProps['onError'] }) {
  const t = useT()
  const [pending, setPending] = useState(false)
  const { custom, wallpaper } = look.value
  async function upload(file: File) {
    setPending(true)
    try {
      const image = await request<{ url: string }>('/images?purpose=wallpaper', 'POST', file)
      look.change({ wallpaper: 'custom', custom: config.shape.custom.unwrap().parse(image.url) })
    } catch (e) {
      onError(e)
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="stack">
      {custom && (
        <div className="backgrounds">
          <button
            type="button"
            aria-pressed={wallpaper === 'plain'}
            onClick={() => look.change({ wallpaper: 'plain' })}
          >
            <span>{t('无背景')}</span>
          </button>
          <button
            type="button"
            aria-pressed={wallpaper === 'custom'}
            onClick={() => look.change({ wallpaper: 'custom' })}
          >
            <img alt="" src={custom} />
            <span>{t('我的图片')}</span>
          </button>
        </div>
      )}
      <label className="field">
        {t('上传背景到资料库')}
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          disabled={pending}
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) void upload(file)
            e.currentTarget.value = ''
          }}
        />
      </label>
      <Sliders fields={['opacity', 'blur', 'shade']} look={look} />
    </div>
  )
}
