import type { Wire } from '../app-server/client'

export function promptUsage(usage?: Wire, baseline?: Wire) {
  if (!usage?.total) return {}
  const { total, last } = usage
  const reset = baseline && total.totalTokens < baseline.totalTokens
  const count = (key: string) => reset ? last[key] ?? 0
    : Math.max(0, (total[key] ?? 0) - (baseline?.[key] ?? 0))
  const cachedReadTokens = count('cachedInputTokens')
  const cachedWriteTokens = count('cacheWriteInputTokens')
  return { usage: {
    totalTokens: count('totalTokens'),
    inputTokens: Math.max(0, count('inputTokens') - cachedReadTokens - cachedWriteTokens),
    cachedReadTokens, cachedWriteTokens,
    outputTokens: count('outputTokens'), thoughtTokens: count('reasoningOutputTokens')
  } }
}
