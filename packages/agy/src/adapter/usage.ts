import { formatResetTime } from '@tctony/acp-core/reset-time'
import type { SharedServer } from '../shared-server/discovery'
import type { Wire } from '../shared-server/connect'

function windowLabel(bucket: Wire) {
  if (bucket?.window === 'weekly') return 'Weekly'
  if (bucket?.window === '5h') return 'Five Hour'
  const name = String(bucket?.displayName || '')
  if (/weekly/i.test(name)) return 'Weekly'
  if (/five hour|5h/i.test(name)) return 'Five Hour'
  return ''
}

function formatQuotaMarkdown(summaryResponse: Wire, sessionUsage?: Wire) {
  const groups = summaryResponse?.response?.groups || summaryResponse?.groups
  if (!Array.isArray(groups) || !groups.length) return ''

  const lines = []
  if (sessionUsage && sessionUsage.size > 0) {
    const pct = Math.round((sessionUsage.used / sessionUsage.size) * 1000) / 10
    lines.push('### Session', '')
    lines.push(`- Context: ${sessionUsage.used} / ${sessionUsage.size} (${pct}%)`, '')
  }

  lines.push('### Quota', '')
  let bucketCount = 0
  for (const group of groups) {
    if (!group?.displayName || !Array.isArray(group.buckets) || !group.buckets.length) continue
    const groupLines = []
    for (const bucket of group.buckets) {
      const label = windowLabel(bucket)
      const frac = Number(bucket?.remainingFraction)
      if (!label || !Number.isFinite(frac)) continue
      const pct = Math.max(0, Math.min(100, Math.round(frac * 100)))
      const reset = typeof bucket.resetTime === 'string'
        ? formatResetTime(Date.parse(bucket.resetTime)) : ''
      const suffix = reset ? ` (resets ${reset})` : ''
      groupLines.push(`  - ${label} Limit Remaining: ${pct}%${suffix}`)
      bucketCount++
    }
    if (groupLines.length) {
      lines.push(`- **${group.displayName}**`, ...groupLines)
    }
  }
  if (!bucketCount) return ''
  return lines.join('\n') + '\n'
}

export async function readQuota(server: SharedServer, sessionUsage?: Wire) {
  const summary = await server.call('RetrieveUserQuotaSummary', { forceRefresh: true }, 4500)
  const text = formatQuotaMarkdown(summary, sessionUsage)
  if (!text) throw new Error('Incomplete /usage')
  return text
}

// The server can repeat a model call on several steps and revise the same step in place.
// Keep only counters and IDs, never the provider headers carried by modelUsage.
export class TurnUsage {
  private steps = new Map<number, { id: string; counts: Record<string, number> }>()

  constructor(private from: number) {}

  record(index: number, value?: Wire) {
    if (index < this.from || !value) return
    const counts: Record<string, number> = {}
    for (const field of ['inputTokens', 'outputTokens', 'thinkingOutputTokens',
      'cacheReadTokens', 'cacheWriteTokens']) {
      if (value[field] == null) continue
      const n = Number(value[field])
      if (Number.isSafeInteger(n) && n >= 0) counts[field] = n
    }
    if (counts.inputTokens == null && counts.outputTokens == null) return
    const id = value.messageId || value.responseId || 'step-' + index
    this.steps.set(index, { id, counts })
  }

  result() {
    if (!this.steps.size) return undefined
    const calls = new Map([...this.steps.values()].map(({ id, counts }) => [id, counts]))
    const sum = (field: string) => {
      let total
      for (const call of calls.values()) {
        if (field in call) total = (total ?? 0) + call[field]
      }
      return total
    }
    // Shared Server reports uncached input. Thinking is already included in output.
    const inputTokens = sum('inputTokens') ?? 0
    const outputTokens = sum('outputTokens') ?? 0
    const cachedReadTokens = sum('cacheReadTokens')
    const cachedWriteTokens = sum('cacheWriteTokens')
    const totalTokens = inputTokens + outputTokens + (cachedReadTokens ?? 0) +
      (cachedWriteTokens ?? 0)
    return {
      inputTokens, outputTokens, totalTokens, cachedReadTokens, cachedWriteTokens,
      thoughtTokens: sum('thinkingOutputTokens')
    }
  }
}
