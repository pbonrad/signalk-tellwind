import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ClockGate, FALLBACK_FLOOR, loadBuildFloor } from '../src/clock'

const FLOOR = new Date('2026-12-01T00:00:00.000Z')
const before = FLOOR.getTime() - 86_400_000
const after = FLOOR.getTime() + 86_400_000

describe('ClockGate', () => {
  it('waits while the system clock is before the floor and no GPS time was seen', () => {
    expect(new ClockGate(FLOOR).state(before).valid).toBe(false)
    expect(new ClockGate(FLOOR).state(0).valid).toBe(false) // 1970 after cold boot
  })

  it('opens when the system clock reaches the floor', () => {
    expect(new ClockGate(FLOOR).state(after)).toEqual({ valid: true, reason: 'floor', skewMs: null })
  })

  it('opens on a valid navigation.datetime and reports skew', () => {
    const g = new ClockGate(FLOOR)
    g.onDatetime('2026-12-03T12:00:00.000Z', before)
    const s = g.state(before)
    expect(s.valid).toBe(true)
    expect(s.reason).toBe('gps')
    expect(s.skewMs).toBe(before - Date.parse('2026-12-03T12:00:00.000Z'))
  })

  it('ignores invalid or pre-floor GPS times', () => {
    const g = new ClockGate(FLOOR)
    g.onDatetime('garbage', before)
    g.onDatetime(12345, before)
    g.onDatetime(null, before)
    g.onDatetime('2006-04-16T00:00:00Z', before) // GPS week rollover artefact
    expect(g.state(before).valid).toBe(false)
  })
})

describe('loadBuildFloor', () => {
  it('reads build-info.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-clock-'))
    fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ buildTime: '2027-01-02T03:04:05.000Z' }))
    expect(loadBuildFloor(dir).toISOString()).toBe('2027-01-02T03:04:05.000Z')
  })

  it('falls back when the file is missing or invalid', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-clock-'))
    expect(loadBuildFloor(dir).toISOString()).toBe(FALLBACK_FLOOR)
    fs.writeFileSync(path.join(dir, 'build-info.json'), '{nope')
    expect(loadBuildFloor(dir).toISOString()).toBe(FALLBACK_FLOOR)
  })
})
