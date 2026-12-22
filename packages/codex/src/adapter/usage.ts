import { formatResetTime } from '@tctony/acp-core/reset-time'
import type { AppServer, Wire } from '../app-server/client'

function period(minutes: number) {
  if (!Number.isFinite(minutes) || minutes <= 0) return ''
  if (minutes % 1440 === 0) return ' (' + minutes / 1440 + 'd)'
  if (minutes % 60 === 0) return ' (' + minutes / 60 + 'h)'
  return ' (' + minutes + ' min)'
}

export async function readQuota(server: AppServer, threadId?: string) {
  const limits = await server.call('account/rateLimits/read', {
    threadId, excludeResetCreditDetails: true
  })
  const buckets: [string, Wire][] = Object.entries(limits.rateLimitsByLimitId ?? {})
  if (!buckets.length && limits.rateLimits) buckets.push(['Limit', limits.rateLimits])
  const lines: string[] = []
  for (const [id, bucket] of buckets) {
    const label = bucket.limitName || bucket.limitId || id
    for (const window of [bucket.primary, bucket.secondary]) {
      if (!Number.isFinite(window?.usedPercent)) continue
      const left = Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)))
      const reset = Number.isFinite(window.resetsAt) && window.resetsAt > 0
        ? formatResetTime(window.resetsAt * 1000) : ''
      const suffix = reset ? ' (resets ' + reset + ')' : ''
      lines.push(label + period(window.windowDurationMins) + ': ' + left + '% left' + suffix)
    }
  }
  return lines
}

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
