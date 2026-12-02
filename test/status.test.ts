import { describe, expect, it } from 'vitest'
import { formatStatus, type StatusInput } from '../src/status'
import type { UploaderState } from '../src/uploader'

const at = (h: number, m: number) => Date.UTC(2026, 11, 1, h, m)

function input(over: Partial<StatusInput> = {}, up: Partial<UploaderState> = {}): StatusInput {
  return {
    uploader: {
      authFailed: false,
      uploading: false,
      consecutiveFailures: 0,
      nextAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      batchSize: 100,
      ...up,
    },
    pending: 0,
    waitingForClock: false,
    lastRecordAt: null,
    clockSkewMs: null,
    dropped: 0,
    queueError: null,
    configWarnings: [],
    ...over,
  }
}

describe('formatStatus', () => {
  it('before the first record', () => {
    expect(formatStatus(input()).message).toBe('Running, first record at the end of this interval · 0 records waiting')
  })

  it('normal operation', () => {
    const s = formatStatus(input({ lastRecordAt: at(10, 5) }, { lastSuccessAt: at(10, 5) }))
    expect(s).toEqual({ level: 'status', message: 'Recorded 10:05 UTC · Uploaded 10:05 UTC · 0 records waiting' })
  })

  it('offline with backlog', () => {
    const s = formatStatus(
      input(
        { lastRecordAt: at(10, 15), pending: 3 },
        { lastError: 'network error (ENOTFOUND) (https://tellwind.example.com/api/v1/ingest)', nextAttemptAt: at(10, 20) },
      ),
    )
    expect(s.level).toBe('status')
    expect(s.message).toBe(
      'Recorded 10:15 UTC · Upload failing: network error (ENOTFOUND) (https://tellwind.example.com/api/v1/ingest); retry 10:20 UTC · 3 records waiting',
    )
  })

  it('auth failure is an error with a clear action', () => {
    const s = formatStatus(input({ pending: 1 }, { authFailed: true, lastError: 'Server rejected API key (401)' }))
    expect(s).toEqual({
      level: 'error',
      message: 'Server rejected API key (401) — update the key in plugin config. 1 record waiting.',
    })
  })

  it('queue write failure is an error', () => {
    expect(formatStatus(input({ queueError: 'ENOSPC', pending: 7 }))).toEqual({
      level: 'error',
      message: 'Cannot store record: ENOSPC. 7 records waiting.',
    })
  })

  it('waiting for clock', () => {
    expect(formatStatus(input({ waitingForClock: true })).message).toMatch(/^Waiting for valid clock/)
  })

  it('shows warnings: dropped, rejected, clock skew, config', () => {
    const m = formatStatus(
      input(
        { lastRecordAt: at(10, 5), dropped: 2, clockSkewMs: -12 * 60_000, configWarnings: ['Server URL is not https'] },
        { rejected: 1 },
      ),
    ).message
    expect(m).toContain('2 oldest records dropped (storage limit)')
    expect(m).toContain('1 record refused by server')
    expect(m).toContain('Warning: system clock differs from GPS by 12 min')
    expect(m).toContain('Warning: Server URL is not https')
  })

  it('no skew warning under 5 minutes', () => {
    expect(formatStatus(input({ clockSkewMs: 4 * 60_000 })).message).not.toContain('clock differs')
  })
})
