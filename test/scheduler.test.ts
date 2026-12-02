import { describe, expect, it } from 'vitest'
import { ClockGate } from '../src/clock'
import { AggregatingSampler, type SampleRecord } from '../src/sampler'
import { Scheduler, type SchedulerDeps, type TickResult } from '../src/scheduler'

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
