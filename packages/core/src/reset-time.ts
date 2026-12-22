import { execFileSync } from 'node:child_process'

export function formatResetTime(ms: number) {
  if (!Number.isFinite(new Date(ms).getTime())) return ''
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
