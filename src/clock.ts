import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * Clock gate: snapshots are taken only once the system clock looks sane, i.e.
 * system time >= build-time floor date, OR a valid navigation.datetime (GPS)
 * has been received. Record timestamps always come from the system clock.
 */

/** Used when dist/build-info.json is missing (tests, dev). Bump on release. */
export const FALLBACK_FLOOR = '2026-12-01T00:00:00.000Z'

/** Warn when system and GPS time differ by more than this. */
export const SKEW_WARN_MS = 5 * 60 * 1000

/** Reads the floor date written by `npm run build` (scripts/write-build-info.mjs). */
export function loadBuildFloor(dir: string = __dirname): Date {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dir, 'build-info.json'), 'utf8')) as { buildTime?: unknown }
    const d = typeof info.buildTime === 'string' ? new Date(info.buildTime) : null
    if (d && !Number.isNaN(d.getTime())) return d
  } catch {
    // fall through
  }
  return new Date(FALLBACK_FLOOR)
}

export type ClockState =
  | { valid: true; reason: 'floor' | 'gps'; skewMs: number | null }
  | { valid: false; reason: 'waiting'; skewMs: null }

export class ClockGate {
  private gpsOffsetMs: number | null = null

  constructor(private readonly floor: Date) {}

  /** Feed navigation.datetime values. `systemNowMs` = Date.now() at receipt. */
  onDatetime(value: unknown, systemNowMs: number): void {
    if (typeof value !== 'string') return
    const gps = Date.parse(value)
    // Ignore obviously bogus GPS dates (e.g. week-rollover 1999/2019 artefacts before the floor).
    if (Number.isNaN(gps) || gps < this.floor.getTime()) return
    this.gpsOffsetMs = systemNowMs - gps
  }

  state(systemNowMs: number): ClockState {
    if (this.gpsOffsetMs !== null) return { valid: true, reason: 'gps', skewMs: this.gpsOffsetMs }
    if (systemNowMs >= this.floor.getTime()) return { valid: true, reason: 'floor', skewMs: null }
    return { valid: false, reason: 'waiting', skewMs: null }
  }
}
