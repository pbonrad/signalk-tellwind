import { describe, expect, it } from 'vitest'
import { SCALAR_PATHS } from '../src/paths'
import { AggregatingSampler, type SampleRecord } from '../src/sampler'
import { validator } from './helpers/contract'
import { checkRecordV2 } from './mock/mockIngestServer'

const END = new Date('2026-12-01T10:05:00.000Z')
const STALE_MS = 60_000
const validateRecord = validator('Record')

function sampler(batteryIds: string[] = [], intervalSeconds = 300) {
  return new AggregatingSampler({ stalenessMs: STALE_MS, batteryIds, intervalSeconds })
}

/** Every record must satisfy the contract and the mock server. */
function take(s: AggregatingSampler, monoNowMs: number, end = END): SampleRecord {
  const r = s.takeRecord(end, monoNowMs)
  expect(validateRecord(r)).toBeNull()
  expect(checkRecordV2(r)).toBeNull()
  return r
}

/** Feed `values[i]` for `path` at second i and sample once per second. */
function run(s: AggregatingSampler, feed: Record<string, unknown[]>, seconds: number, from = 0): number {
  for (let i = 0; i < seconds; i++) {
    const t = (from + i) * 1000
    for (const [path, vals] of Object.entries(feed)) {
      const v = vals[i]
      if (v !== undefined) s.onValue(path, v, t)
    }
    s.sample(t)
  }
  return (from + seconds - 1) * 1000
}

describe('AggregatingSampler', () => {
  it('records every known key as null when nothing was received', () => {
    const s = sampler()
    s.sample(0)
    const r = take(s, 0)
    expect(r).toMatchObject({ ts: '2026-12-01T10:05:00.000Z', intervalSeconds: 300, samples: 1 })
    for (const p of SCALAR_PATHS) expect(r.values[p]).toBeNull()
    expect(r.values['navigation.position']).toBeNull()
    expect(r.values['navigation.attitude.roll']).toBeNull()
    expect(r.values['navigation.attitude.pitch']).toBeNull()
    expect(Object.keys(r.values)).toHaveLength(SCALAR_PATHS.length + 3)
  })

  it('summarises linear values per second', () => {
    const s = sampler()
    const end = run(s, { 'navigation.speedOverGround': [3, 4, 5], 'environment.wind.speedTrue': [5, 9, 7] }, 3)
    const r = take(s, end)
    expect(r.samples).toBe(3)
    expect(r.values['navigation.speedOverGround']).toEqual({ avg: 4, min: 3, max: 5, n: 3 })
    expect(r.values['environment.wind.speedTrue']).toEqual({ avg: 7, min: 5, max: 9, n: 3 })
  })

  it('weights every second equally, however often a source sends', () => {
    const s = sampler()
    // A 10 Hz burst of 9.0 within one second, then 1.0 for two seconds:
    for (let k = 0; k < 10; k++) s.onValue('environment.wind.speedApparent', 9, k * 100)
    s.sample(999)
    s.onValue('environment.wind.speedApparent', 1, 1000)
    s.sample(1000)
    s.sample(2000)
    expect(take(s, 2000).values['environment.wind.speedApparent']).toEqual({ avg: 3.6667, min: 1, max: 9, n: 3 })
  })

  it('holds the latest value between updates (slow sources count every second)', () => {
    const s = sampler()
    s.onValue('electrical.batteries.house.voltage', 12.8, 0)
    for (let i = 0; i < 30; i++) s.sample(i * 1000)
    expect(take(s, 29_000).values['electrical.batteries.house.voltage']).toEqual({ avg: 12.8, min: 12.8, max: 12.8, n: 30 })
  })

  it('averages angles as directions', () => {
    const s = sampler()
    const rad = (d: number) => (d * Math.PI) / 180
    const end = run(
      s,
      {
        'navigation.headingTrue': [rad(350), rad(10)],
        'environment.wind.angleApparent': [rad(-40), rad(-50)],
      },
      2,
    )
    const r = take(s, end)
    expect(r.values['navigation.headingTrue']).toMatchObject({ mean: 0, n: 2 })
    const awa = r.values['environment.wind.angleApparent'] as { mean: number }
    expect((awa.mean * 180) / Math.PI).toBeCloseTo(-45, 1)
  })

  it('skips COG while SOG is below 0.3 kn, keeps it when SOG is unknown', () => {
    const s = sampler()
    // 0–1 s drifting (SOG 0.05), 2–3 s sailing (SOG 3); COG swings while drifting
    const end = run(
      s,
      { 'navigation.speedOverGround': [0.05, 0.05, 3, 3], 'navigation.courseOverGroundTrue': [3, 0.5, 1.5, 1.5] },
      4,
    )
    expect(take(s, end).values['navigation.courseOverGroundTrue']).toEqual({ mean: 1.5, spread: 0, n: 2 })

    const noSog = sampler()
    noSog.onValue('navigation.courseOverGroundTrue', 1.5, 0)
    noSog.sample(0)
    expect(take(noSog, 0).values['navigation.courseOverGroundTrue']).toEqual({ mean: 1.5, spread: 0, n: 1 })
  })

  it('counts only fresh seconds (n) and is null with none', () => {
    const s = sampler()
    s.onValue('environment.depth.belowTransducer', 12, 0)
    for (let i = 0; i <= 120; i++) s.sample(i * 1000) // fresh for 0…60 s (61 samples)
    const r = take(s, 120_000)
    expect(r.samples).toBe(121)
    expect(r.values['environment.depth.belowTransducer']).toEqual({ avg: 12, min: 12, max: 12, n: 61 })
    s.sample(121_000)
    expect(take(s, 121_000).values['environment.depth.belowTransducer']).toBeNull()
  })

  it('stops counting a value once its source timed out', () => {
    const s = sampler()
    s.onValue('navigation.speedThroughWater', 3, 0)
    s.sample(0)
    s.sample(1000)
    s.onTimedOut('navigation.speedThroughWater')
    s.sample(2000)
    expect(take(s, 2000).values['navigation.speedThroughWater']).toMatchObject({ n: 2 })
  })

  it('ignores non-numeric, NaN and Infinity values without throwing', () => {
    const s = sampler()
    s.onValue('navigation.speedOverGround', 'fast', 0)
    s.onValue('navigation.headingTrue', NaN, 0)
    s.onValue('environment.wind.speedTrue', Infinity, 0)
    s.onValue('navigation.position', { latitude: 'x' }, 0)
    s.onValue('navigation.attitude', 'level', 0)
    s.sample(0)
    const r = take(s, 0)
    expect(r.values['navigation.speedOverGround']).toBeNull()
    expect(r.values['navigation.headingTrue']).toBeNull()
    expect(r.values['environment.wind.speedTrue']).toBeNull()
    expect(r.values['navigation.position']).toBeNull()
  })

  it('records the latest fresh position at the boundary', () => {
    const s = sampler()
    s.onValue('navigation.position', { latitude: 54.3, longitude: 10.1 }, 0)
    s.onValue('navigation.position', { latitude: 54.4, longitude: 10.2, altitude: 3 }, 5000)
    s.sample(5000)
    expect(take(s, 6000).values['navigation.position']).toEqual({ latitude: 54.4, longitude: 10.2 })
    expect(take(s, 5000 + STALE_MS + 1).values['navigation.position']).toBeNull()
  })

  it('summarises heel and pitch from partial attitude updates', () => {
    const s = sampler()
    s.onValue('navigation.attitude', { roll: 0.1, pitch: 0.02, yaw: 1 }, 0)
    s.sample(0)
    s.onValue('navigation.attitude', { roll: 0.3 }, 1000) // pitch keeps 0.02
    s.sample(1000)
    s.onValue('navigation.attitude', { roll: -0.1 }, 2000)
    s.sample(2000)
    const r = take(s, 2000)
    expect(r.values['navigation.attitude.roll']).toEqual({ avg: 0.1, min: -0.1, max: 0.3, n: 3 })
    expect(r.values['navigation.attitude.pitch']).toEqual({ avg: 0.02, min: 0.02, max: 0.02, n: 3 })
  })

  it('records configured batteries, or every battery seen', () => {
    const all = sampler()
    all.onValue('electrical.batteries.house.current', -4.2, 0)
    all.onValue('electrical.batteries.starter.voltage', 12.7, 0)
    all.sample(0)
    const r = take(all, 0)
    expect(r.values['electrical.batteries.house.current']).toEqual({ avg: -4.2, min: -4.2, max: -4.2, n: 1 })
    expect(r.values['electrical.batteries.house.voltage']).toBeNull()
    expect(r.values['electrical.batteries.starter.voltage']).toMatchObject({ avg: 12.7 })

    const one = sampler(['house', 'aux'])
    one.onValue('electrical.batteries.starter.voltage', 12.7, 0)
    one.onValue('electrical.batteries.house.capacity.stateOfCharge', 0.87, 0)
    one.sample(0)
    const r2 = take(one, 0)
    expect(r2.values['electrical.batteries.starter.voltage']).toBeUndefined()
    expect(r2.values['electrical.batteries.house.capacity.stateOfCharge']).toMatchObject({ avg: 0.87 })
    expect(r2.values['electrical.batteries.aux.voltage']).toBeNull()
  })

  it('starts each interval from scratch', () => {
    const s = sampler()
    const end = run(s, { 'navigation.speedOverGround': [10, 10] }, 2)
    take(s, end)
    s.onValue('navigation.speedOverGround', 2, 2000)
    s.sample(2000)
    const r = take(s, 2000, new Date('2026-12-01T10:10:00.000Z'))
    expect(r.ts).toBe('2026-12-01T10:10:00.000Z')
    expect(r.samples).toBe(1)
    expect(r.values['navigation.speedOverGround']).toEqual({ avg: 2, min: 2, max: 2, n: 1 })
  })

  it('reports samples 0 for an interval with no tick (e.g. started just before a boundary)', () => {
    const r = take(sampler([], 60), 0)
    expect(r).toMatchObject({ intervalSeconds: 60, samples: 0 })
  })

  it('a full 5-minute interval of realistic data fits the contract', () => {
    const s = sampler()
    const n = 300
    const wave = (i: number, base: number, amp: number) => base + amp * Math.sin(i / 7)
    const feed = {
      'navigation.speedOverGround': Array.from({ length: n }, (_, i) => wave(i, 3.1, 0.6)),
      'navigation.courseOverGroundTrue': Array.from({ length: n }, (_, i) => (6.2 + 0.1 * Math.sin(i / 5)) % (2 * Math.PI)),
      'environment.wind.directionTrue': Array.from({ length: n }, (_, i) => wave(i, 4.71, 0.2)),
      'environment.wind.angleApparent': Array.from({ length: n }, (_, i) => wave(i, -0.78, 0.1)),
      'navigation.attitude': Array.from({ length: n }, (_, i) => ({ roll: wave(i, 0.2, 0.1), pitch: wave(i, 0, 0.05) })),
      'navigation.position': Array.from({ length: n }, (_, i) => ({ latitude: 54.32 + i * 1e-5, longitude: 10.14 })),
      'electrical.batteries.house.current': Array.from({ length: n }, (_, i) => wave(i, -4.5, 2)),
    }
    const end = run(s, feed, n)
    const r = take(s, end)
    expect(r.samples).toBe(300)
    const cog = r.values['navigation.courseOverGroundTrue'] as { mean: number; n: number }
    expect(cog.n).toBe(300)
    expect(cog.mean > 6 || cog.mean < 0.1).toBe(true) // around north, not ~π
    expect(JSON.stringify(r).length).toBeLessThan(2000)
  })
})

// Carried over from the v1 snapshot sampler tests: input handling is unchanged.
describe('AggregatingSampler input handling', () => {
  const one = (feed: (s: AggregatingSampler) => void, batteryIds: string[] = []) => {
    const s = sampler(batteryIds)
    feed(s)
    s.sample(1)
    return take(s, 2).values
  }

  it('ignores unknown paths and other battery fields', () => {
    const v = one((s) => {
      s.onValue('environment.water.temperature', 290, 1)
      s.onValue('electrical.batteries.house.temperature', 300, 1)
      s.onValue('electrical.batteries.house.capacity.remaining', 1000, 1)
    })
    expect(v).not.toHaveProperty('environment.water.temperature')
    expect(Object.keys(v).filter((k) => k.startsWith('electrical'))).toEqual([])
  })

  it('rejects invalid positions', () => {
    for (const bad of [{ latitude: 91, longitude: 0 }, { latitude: 1 }, 'x', null]) {
      expect(one((s) => s.onValue('navigation.position', bad, 1))['navigation.position']).toBeNull()
    }
  })

  it('a null value (e.g. sounder lost bottom) does not count', () => {
    const v = one((s) => s.onValue('environment.depth.belowSurface', null, 1))
    expect(v['environment.depth.belowSurface']).toBeNull()
  })

  it('clears roll and pitch on a null attitude or a timeout', () => {
    expect(
      one((s) => {
        s.onValue('navigation.attitude', { roll: 0.2, pitch: 0.05 }, 1)
        s.onValue('navigation.attitude', null, 1)
      })['navigation.attitude.roll'],
    ).toBeNull()
    const v = one((s) => {
      s.onValue('navigation.attitude', { roll: 0.2, pitch: 0.05 }, 1)
      s.onTimedOut('navigation.attitude')
    })
    expect(v['navigation.attitude.roll']).toBeNull()
    expect(v['navigation.attitude.pitch']).toBeNull()
  })

  it('keeps a seen battery in later records (as null) after it goes quiet', () => {
    const s = sampler()
    s.onValue('electrical.batteries.0.voltage', 12.5, 0)
    s.sample(0)
    take(s, 0)
    s.sample(STALE_MS + 1)
    expect(take(s, STALE_MS + 1).values).toHaveProperty('electrical.batteries.0.voltage', null)
  })

  it('reset() discards the interval', () => {
    const s = sampler()
    s.onValue('navigation.speedOverGround', 3, 0)
    s.sample(0)
    s.reset()
    s.sample(1000)
    const r = take(s, 1000)
    expect(r.samples).toBe(1)
    expect(r.values['navigation.speedOverGround']).toMatchObject({ n: 1 })
  })
})
