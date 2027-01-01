import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClockGate } from '../src/clock'
import { AggregatingSampler, type SampleRecord } from '../src/sampler'
import { Scheduler, type SchedulerDeps, type TickResult } from '../src/scheduler'
import { UnderWay } from '../src/underway'

const FLOOR = new Date('2026-12-01T00:00:00.000Z')
const T = Date.UTC(2026, 11, 1, 10, 2, 17) // 10:02:17

function setup(over: Partial<SchedulerDeps> = {}) {
  const queued: SampleRecord[] = []
  let kicks = 0
  const ticks: TickResult[] = []
  const sampler = new AggregatingSampler({ stalenessMs: 60_000, batteryIds: [], intervalSeconds: 300 })
  const deps: SchedulerDeps = {
    sampler,
    clock: new ClockGate(FLOOR),
    queue: {
      enqueue: async (r) => {
        queued.push(r)
        return 0
      },
    },
    uploader: { kick: () => kicks++ },
    intervalMs: 300_000,
    align: true,
    wallNow: () => T,
    monoNow: () => 1000,
    onTick: (r) => ticks.push(r),
    ...over,
  }
  return { s: new Scheduler(deps), queued, ticks, sampler, kicks: () => kicks }
}

describe('Scheduler timing', () => {
  it('aligns the next tick to the interval boundary', () => {
    const { s } = setup()
    expect(s.nextDelay(T)).toBe(Date.UTC(2026, 11, 1, 10, 5) - T) // 2 min 43 s
    expect(s.nextDelay(Date.UTC(2026, 11, 1, 10, 5))).toBe(300_000)
  })

  it('stamps records with the nearest boundary (end of the interval)', () => {
    const { s } = setup()
    expect(new Date(s.recordTime(Date.UTC(2026, 11, 1, 10, 5, 0, 40))).toISOString()).toBe('2026-12-01T10:05:00.000Z')
    expect(new Date(s.recordTime(Date.UTC(2026, 11, 1, 10, 4, 59, 980))).toISOString()).toBe('2026-12-01T10:05:00.000Z')
  })

  it('without alignment uses the plain interval and exact time', () => {
    const { s } = setup({ align: false })
    expect(s.nextDelay(T)).toBe(300_000)
    expect(s.recordTime(T)).toBe(T)
  })
})

describe('Scheduler.tick', () => {
  it('records the interval, queues it and kicks the uploader', async () => {
    const { s, queued, ticks, sampler, kicks } = setup()
    sampler.onValue('navigation.speedOverGround', 3.2, 900)
    s.sample()
    s.sample()
    const r = await s.tick()
    expect(r).toMatchObject({ kind: 'record', ts: '2026-12-01T10:00:00.000Z', samples: 2, dropped: 0 })
    expect(queued).toHaveLength(1)
    expect(queued[0]!.ts).toBe('2026-12-01T10:00:00.000Z')
    expect(queued[0]!.values['navigation.speedOverGround']).toEqual({ avg: 3.2, min: 3.2, max: 3.2, n: 2 })
    expect(kicks()).toBe(1)
    expect(ticks).toEqual([r])
  })

  it('stores nothing while the clock is not valid and discards those samples', async () => {
    let wall = 0
    const { s, queued, kicks, sampler } = setup({ wallNow: () => wall })
    sampler.onValue('navigation.speedOverGround', 3.2, 900)
    s.sample()
    expect((await s.tick()).kind).toBe('waitingForClock')
    expect(queued).toHaveLength(0)
    expect(kicks()).toBe(0)

    wall = T // clock becomes valid: the next record holds only its own interval
    s.sample()
    await s.tick()
    expect(queued[0]!.samples).toBe(1)
  })

  it('a throwing sampler does not break the per-second sample', () => {
    const { s, sampler } = setup()
    sampler.sample = () => {
      throw new Error('bug')
    }
    expect(() => s.sample()).not.toThrow()
  })

  it('reports queue errors instead of throwing', async () => {
    const { s } = setup({
      queue: {
        enqueue: async () => {
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        },
      },
    })
    const r = await s.tick()
    expect(r.kind).toBe('error')
  })

  it('survives a throwing onTick', async () => {
    const { s } = setup({
      onTick: () => {
        throw new Error('status broke')
      },
    })
    expect((await s.tick()).kind).toBe('record')
  })
})

describe('Scheduler lifecycle', () => {
  it('runs on a timer, kicks the uploader at start, and stops cleanly', async () => {
    const { s, queued, kicks } = setup({ align: false, intervalMs: 20, sampleMs: 5, wallNow: Date.now })
    s.start()
    expect(kicks()).toBe(1) // backlog kick
    await new Promise((r) => setTimeout(r, 110))
    await s.stop()
    const n = queued.length
    expect(n).toBeGreaterThanOrEqual(3)
    expect(queued.some((r) => r.samples > 0)).toBe(true) // the per-second timer ran
    await new Promise((r) => setTimeout(r, 60))
    expect(queued.length).toBe(n) // nothing after stop
  })
})

describe('Scheduler: the first record after a start', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('comes after 15 s and is uploaded at once, so a new setup shows at once whether it works; then the boundaries', async () => {
    vi.useFakeTimers({ now: T }) // 10:02:17
    const { s, queued, kicks } = setup({ wallNow: Date.now })
    s.start()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(queued.map((r) => [r.ts, r.intervalSeconds])).toEqual([['2026-12-01T10:02:32.000Z', 15]])
    expect(queued[0]!.samples).toBeGreaterThanOrEqual(14) // the 15th second may fall into the next record
    expect(kicks()).toBe(2) // backlog at start + the first record
    await vi.advanceTimersByTimeAsync(Date.UTC(2026, 11, 1, 10, 10) - Date.now())
    // each record covers exactly the time since the one before
    expect(queued.map((r) => [r.ts, r.intervalSeconds])).toEqual([
      ['2026-12-01T10:02:32.000Z', 15],
      ['2026-12-01T10:05:00.000Z', 148],
      ['2026-12-01T10:10:00.000Z', 300],
    ])
    await s.stop()
  })

  it('not when the boundary is near anyway (under 30 s away); and not with firstRecordMs 0', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 1, 10, 4, 40) })
    const near = setup({ wallNow: Date.now })
    near.s.start()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(near.queued.map((r) => [r.ts, r.intervalSeconds])).toEqual([['2026-12-01T10:05:00.000Z', 20]])
    await near.s.stop()

    vi.setSystemTime(T)
    const off = setup({ wallNow: Date.now, firstRecordMs: 0 })
    off.s.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(off.queued).toEqual([])
    await off.s.stop()
  })
})

describe('Scheduler: one record per minute under way', () => {
  const at = (h: number, m: number, sec = 0) => Date.UTC(2026, 11, 1, h, m, sec)
  const KNOT = 1852 / 3600
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Runs from `from`; `speed` (kn) by wall time, null = no speed in Signal K; each record as [time, seconds covered, samples]. */
  function boat(from: number, speed: (now: number) => number | null, over: Partial<SchedulerDeps> = {}) {
    vi.useFakeTimers({ now: from })
    const run = setup({ wallNow: Date.now, monoNow: Date.now, underWay: new UnderWay(), ...over })
    let latitude = 54
    const feed = setInterval(() => {
      const kn = speed(Date.now())
      if (kn !== null) run.sampler.onValue('navigation.speedOverGround', kn * KNOT, Date.now())
      latitude += ((kn ?? 0) * KNOT) / 111_320
      run.sampler.onValue('navigation.position', { latitude, longitude: 10 }, Date.now())
    }, 1000)
    run.s.start()
    return {
      ...run,
      until: (t: number) => vi.advanceTimersByTimeAsync(t - Date.now()),
      records: () => run.queued.map((r) => [r.ts.slice(11, 19), r.intervalSeconds]),
      stop: async () => {
        clearInterval(feed)
        await run.s.stop()
      },
    }
  }

  it('moored at the interval; leaving ends the record at the next minute, then one per minute; 10 minutes still and back', async () => {
    const b = boat(at(10, 0), (t) => (t >= at(10, 6, 20) && t < at(10, 12) ? 5 : 0), { firstRecordMs: 0 })
    await b.until(at(10, 31))
    const minutes = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => [`10:${String(from + i).padStart(2, '0')}:00`, 60])
    // 10:06 is over before it leaves at 10:06:20; still from 10:12, so every minute up to 10:21, then the interval's ends again
    expect(b.records()).toEqual([['10:05:00', 300], ['10:07:00', 120], ...minutes(8, 21), ['10:25:00', 240], ['10:30:00', 300]])
    // every second counted once
    const samples = b.queued.reduce((n, r) => n + r.samples, 0)
    expect(Math.abs(samples - 30 * 60)).toBeLessThanOrEqual(1)
    await b.stop()
  })

  it('a wait at a lock keeps the minutes', async () => {
    const b = boat(at(10, 0), (t) => (t >= at(10, 10) && t < at(10, 18) ? 0 : 5), { firstRecordMs: 0 })
    await b.until(at(10, 30, 1))
    expect(b.queued).toHaveLength(30)
    await b.stop()
  })

  it('already under way at the start: the short first record, then every minute', async () => {
    const b = boat(at(10, 2, 17), () => 5)
    await b.until(at(10, 5, 1))
    expect(b.records()).toEqual([['10:02:32', 15], ['10:03:00', 28], ['10:04:00', 60], ['10:05:00', 60]])
    await b.stop()
  })

  it('without a speed by the positions; GPS noise at the berth is no movement', async () => {
    let n = 0
    const b = boat(at(10, 0), () => null, { firstRecordMs: 0 })
    const jitter = setInterval(() => b.sampler.onValue('navigation.position', { latitude: 54 + (n++ % 2) * 0.0001, longitude: 10 }, Date.now()), 1000)
    await b.until(at(10, 10, 1))
    expect(b.records()).toEqual([['10:05:00', 300], ['10:10:00', 300]])
    clearInterval(jitter)
    await b.stop()

    const u = new UnderWay()
    u.add(null, { latitude: 54, longitude: 10 })
    expect(u.minute()).toBe(false)
    u.add(null, { latitude: 54.0005, longitude: 10 }) // 55 m
    expect(u.minute()).toBe(true)
    u.add(null, null)
    for (let i = 0; i < 9; i++) expect(u.minute()).toBe(true)
    expect(u.minute()).toBe(false)
  })

  it('an interval that is no multiple of a minute keeps its own ends', async () => {
    const b = boat(at(10, 0), () => 0, { intervalMs: 150_000, firstRecordMs: 0 })
    await b.until(at(10, 5, 1))
    expect(b.records()).toEqual([['10:02:30', 150], ['10:05:00', 150]])
    await b.stop()
  })

  it('a timer that fires just before its boundary makes one record there, not two', async () => {
    let early = 0
    const b = boat(at(10, 0), () => 5, { firstRecordMs: 0, wallNow: () => Date.now() - early })
    await b.until(at(10, 1, 30))
    early = 2 // from now on every timer comes 2 ms early by the wall clock
    await b.until(at(10, 4, 30))
    const times = b.queued.map((r) => r.ts)
    expect(new Set(times).size).toBe(times.length)
    expect(b.queued.slice(1).every((r) => r.intervalSeconds === 60)).toBe(true)
    await b.stop()
  })

  it('goes on when the clock is set back an hour', async () => {
    let back = 0
    const b = boat(at(10, 0), () => 0, { firstRecordMs: 0, wallNow: () => Date.now() - back })
    await b.until(at(10, 6))
    back = 3600_000
    await b.until(at(10, 16))
    expect(b.queued.filter((r) => r.ts.slice(11, 13) === '09').length).toBeGreaterThanOrEqual(2)
    await b.stop()
  })
})
