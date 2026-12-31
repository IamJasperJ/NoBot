// Pi separates cache reads and writes from newly processed input. Reasoning is part of output.
export interface UsageParts {
  inputTokens?: number
  cacheRead?: number
  cacheWrite?: number
  outputTokens?: number
  reasoningTokens?: number
}

export interface UsageSummary extends UsageParts {
  totalInput?: number
  cacheRatio?: number
  reasoningRatio?: number
  nonReasoningOutput?: number
  estimateError?: number
}

function count(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
}

export function summarizeUsage(usage: UsageParts, estimate?: number): UsageSummary {
  const { inputTokens, cacheRead, cacheWrite, outputTokens, reasoningTokens } = usage
  const summary: UsageSummary = {}
  // Adapters initialize counters to zero even when the provider sends no usage record.
  if (!inputTokens && !cacheRead && !cacheWrite && !outputTokens && !reasoningTokens) return summary
  if (count(inputTokens)) summary.inputTokens = inputTokens
  if (count(cacheRead)) summary.cacheRead = cacheRead
  if (count(cacheWrite)) summary.cacheWrite = cacheWrite
  if (count(inputTokens) && count(cacheRead) && count(cacheWrite)) {
    const total = inputTokens + cacheRead + cacheWrite
    if (count(total) && total > 0) {
      summary.totalInput = total
      summary.cacheRatio = cacheRead / total
      if (count(estimate)) summary.estimateError = (estimate - total) / total
    }
  }
  if (count(outputTokens)) {
    summary.outputTokens = outputTokens
    if (count(reasoningTokens) && reasoningTokens <= outputTokens) {
      summary.reasoningTokens = reasoningTokens
      summary.nonReasoningOutput = outputTokens - reasoningTokens
      if (outputTokens > 0) summary.reasoningRatio = reasoningTokens / outputTokens
    }
  }
  return summary
}
