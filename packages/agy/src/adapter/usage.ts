import { execFileSync } from 'node:child_process'
import type { SharedServer } from '../shared-server/discovery'
import type { Wire } from '../shared-server/connect'

function formatResetTime(iso: string) {
  if (typeof iso !== 'string' || !iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  // Match the system %Z abbreviation used by the CLI and editor. Intl can
  // return a numeric offset instead (e.g. GMT+8 instead of CST).
  const seconds = String(Math.floor(ms / 1000))
  const args = process.platform === 'linux' ? ['-d', '@' + seconds] : ['-r', seconds]
  try {
    return execFileSync('/bin/date', [...args, '+%Y-%m-%d %H:%M %Z'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    // Retain portable UTC output where the system date utility is unavailable.
  }
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
  )
}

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
      const reset = formatResetTime(bucket.resetTime)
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
