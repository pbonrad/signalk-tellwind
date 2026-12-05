import { SKEW_WARN_MS } from './clock'
import type { Calculated } from './sampler'
import type { UploaderState } from './uploader'

export interface StatusInput {
  uploader: Readonly<UploaderState>
  pending: number
  waitingForClock: boolean
  /** End of the last interval recorded. */
  lastRecordAt: number | null
  /** Most recent GPS-vs-system clock difference, if known. */
  clockSkewMs: number | null
  /** Records dropped by the storage limit since start. */
  dropped: number
  /** Last error writing to the queue, if the most recent tick failed. */
  queueError: string | null
  configWarnings: readonly string[]
  /** True wind calculated in the last interval (none in Signal K). */
  calculated?: Calculated
}

/** "True wind calculated (STW, magnetic heading)", or null when nothing was calculated. */
export function calculatedNote(c: Calculated | undefined): string | null {
  if (!c?.wind && !c?.direction) return null
  const from: string[] = []
  if (c.wind === 'stw') from.push('apparent wind and STW')
  if (c.wind === 'sog') from.push('apparent wind and SOG, no log')
  if (c.direction === 'magnetic') from.push('magnetic heading')
  return from.length ? `True wind calculated (${from.join(', ')})` : 'True wind direction calculated'
}

export interface StatusMessage {
  level: 'status' | 'error'
  message: string
}

/** "10:05 UTC" */
export function hhmm(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16) + ' UTC'
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/** One line for the Signal K plugin status. Never contains the API key. */
export function formatStatus(s: StatusInput): StatusMessage {
  const waiting = `${plural(s.pending, 'record')} waiting`

  if (s.uploader.authFailed) {
    return {
      level: 'error',
      message: `${s.uploader.lastError ?? 'Server rejected API key'} — update the key in plugin config. ${waiting}.`,
    }
  }
  if (s.queueError) {
    return { level: 'error', message: `Cannot store record: ${s.queueError}. ${waiting}.` }
  }

  const parts: string[] = []
  if (s.waitingForClock) {
    parts.push('Waiting for valid clock (no records until system time or GPS time is set)')
  } else if (s.lastRecordAt !== null) {
    parts.push(`Recorded ${hhmm(s.lastRecordAt)}`)
  } else {
    parts.push('Running, first record at the end of this interval')
  }

  const u = s.uploader
  if (u.lastError && u.nextAttemptAt !== null) {
    parts.push(`Upload failing: ${u.lastError}; retry ${hhmm(u.nextAttemptAt)}`)
  } else if (u.lastError) {
    parts.push(u.lastError)
  } else if (u.lastSuccessAt !== null) {
    parts.push(`Uploaded ${hhmm(u.lastSuccessAt)}`)
  }
  parts.push(waiting)

  if (s.dropped > 0) parts.push(`${plural(s.dropped, 'oldest record')} dropped (storage limit)`)
  if (u.rejected > 0) parts.push(`${plural(u.rejected, 'record')} refused by server (see queue/rejected)`)
  if (s.clockSkewMs !== null && Math.abs(s.clockSkewMs) > SKEW_WARN_MS) {
    parts.push(`Warning: system clock differs from GPS by ${Math.round(Math.abs(s.clockSkewMs) / 60_000)} min`)
  }
  const calculated = calculatedNote(s.calculated)
  if (calculated) parts.push(calculated)
  for (const w of s.configWarnings) parts.push(`Warning: ${w}`)

  return { level: 'status', message: parts.join(' · ') }
}
