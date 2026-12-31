import { faArrowsRotate } from '@fortawesome/free-solid-svg-icons'
import type { QualitySummary } from '../../../src/runtime/quality.ts'
import { useData } from '../api.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'

const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 })

export function RecentGenerations({ model }: { model: string }) {
  const t = useT()
  const { data, error, refetch, isFetching } = useData<QualitySummary>(
    `/providers/quality?model=${encodeURIComponent(model)}`,
  )
  return (
    <>
      <div className="spread">
        <small>
          {data
            ? t('当前账号工作区运行期间，最近 {limit} 次任务。取消和连接测试不计入。').replace(
                '{limit}',
                String(data.windowSize),
              )
            : isFetching && t('加载中…')}
        </small>
        <IconButton
          icon={faArrowsRotate}
          label={t('刷新生成统计')}
          disabled={isFetching}
          onClick={() => void refetch()}
        />
      </div>
      {error && <small role="alert">{error.message}</small>}
      {data && !data.count && <small>{t('当前连接与模型暂无生成记录。')}</small>}
      {!!data?.count && (
        <>
          <small>
            {t('任务数')} {data.count} · {t('平均耗时')} {data.meanMs} ms
          </small>
          {(
            [
              ['失败率', data.failed],
              ['达到输出上限', data.clipped],
              ['模型未返回正文', data.empty],
            ] as const
          ).map(([label, value]) => (
            <div className="spread" key={label}>
              <span>{t(label)}</span>
              <span>
                {value}/{data.count} · {percent.format(value / data.count)}
              </span>
            </div>
          ))}
          {data.reasoningRatio !== undefined && (
            <small>
              {t('推理占比')} {percent.format(data.reasoningRatio)} · {t('按模型已报告推理用量的输出计算。')}
            </small>
          )}
          {data.empty >= 2 && <small>{t('多次未返回正文。请核对生成详情中的结束原因和推理用量。')}</small>}
          {data.clipped >= 2 && <small>{t('多次达到输出上限。请检查回复长度和推理预算。')}</small>}
        </>
      )}
    </>
  )
}
