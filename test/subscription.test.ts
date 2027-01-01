import type { Delta, SubscribeMessage, Unsubscribes } from '@signalk/server-api'
import { describe, expect, it } from 'vitest'
import { ClockGate } from '../src/clock'
import { AggregatingSampler } from '../src/sampler'
import { handleDelta, subscribe, type SubscriptionDeps } from '../src/subscription'
import { createFakeApp } from './helpers/fakeApp'

const NOW = new Date('2026-12-01T10:00:00.000Z')

function deps(over: Partial<SubscriptionDeps> = {}) {
  let mono = 1000
  const errors: unknown[] = []
  const d: SubscriptionDeps = {
    sampler: new AggregatingSampler({ stalenessMs: 60_000, batteryIds: [], intervalSeconds: 300 }),
    clock: new ClockGate(new Date('2026-12-01T00:00:00.000Z')),
    batteryIds: [],
    monoNow: () => mono,
    wallNow: () => 0,
    onError: (e) => errors.push(e),
    ...over,
  }
  return { d, errors, setMono: (m: number) => (mono = m) }
}

/** One per-second sample, then the interval's values. */
function values(d: SubscriptionDeps) {
  d.sampler.sample(1000)
  return d.sampler.takeRecord(NOW, 1000).values
}

const delta = (values: Array<{ path: string; value: unknown; state?: object }>): Delta =>
  ({ context: 'vessels.self', updates: [{ $source: 'test', timestamp: NOW.toISOString(), values }] }) as unknown as Delta

describe('handleDelta', () => {
  it('feeds values to the sampler', () => {
    const { d } = deps()
    handleDelta(
      delta([
        { path: 'navigation.speedOverGround', value: 3.1 },
        { path: 'navigation.attitude', value: { roll: 0.1, pitch: 0.02, yaw: 0 } },
        { path: 'electrical.batteries.house.voltage', value: 12.8 },
      ]),
      d,
    )
    const v = values(d)
    expect(v['navigation.speedOverGround']).toMatchObject({ avg: 3.1, n: 1 })
    expect(v['navigation.attitude.roll']).toMatchObject({ avg: 0.1 })
    expect(v['electrical.batteries.house.voltage']).toMatchObject({ avg: 12.8 })
  })

  it('routes navigation.datetime to the clock gate only', () => {
    const { d } = deps()
    expect(d.clock.state(0).valid).toBe(false)
    handleDelta(delta([{ path: 'navigation.datetime', value: '2026-12-02T00:00:00.000Z' }]), d)
    expect(d.clock.state(0).valid).toBe(true)
    expect(values(d)).not.toHaveProperty('navigation.datetime')
  })

  it('treats state.timedOut as stale', () => {
    const { d } = deps()
    handleDelta(delta([{ path: 'environment.depth.belowSurface', value: 12 }]), d)
    handleDelta(
      delta([{ path: 'environment.depth.belowSurface', value: null, state: { timedOut: true, lastValue: { value: 12 } } }]),
      d,
    )
    expect(values(d)['environment.depth.belowSurface']).toBeNull()
  })

  it('survives malformed deltas', () => {
    const { d } = deps()
    for (const bad of [{}, { updates: null }, { updates: [null, { meta: [] }, { values: [null, { value: 1 }] }] }]) {
      expect(() => handleDelta(bad as unknown as Delta, d)).not.toThrow()
    }
  })
})

describe('subscribe', () => {
  it('subscribes on vessels.self with instant policy, and unsubscribes cleanly', () => {
    let captured: SubscribeMessage | undefined
    let callback: ((d: Delta) => void) | undefined
    let unsubscribed = 0
    const { app } = createFakeApp({
      subscriptionmanager: {
        subscribe: (msg: SubscribeMessage, unsubs: Unsubscribes, _err: unknown, cb: (d: Delta) => void) => {
          captured = msg
          callback = cb
          unsubs.push(() => unsubscribed++)
        },
      },
    })
    const { d } = deps()
    const unsubscribes: Unsubscribes = []
    subscribe(app, unsubscribes, d)

    expect(captured?.context).toBe('vessels.self')
    expect(captured?.subscribe.every((s) => s.policy === 'instant' && s.minPeriod === 1000)).toBe(true)
    expect(captured?.subscribe.map((s) => s.path)).toContain('electrical.batteries.*')

    callback?.(delta([{ path: 'navigation.speedOverGround', value: 2 }]))
    expect(values(d)['navigation.speedOverGround']).toMatchObject({ avg: 2 })

    unsubscribes.forEach((u) => u())
    expect(unsubscribed).toBe(1)
  })

  it('reports errors from the delta handler instead of throwing into the server', () => {
    let callback: ((d: Delta) => void) | undefined
    const { app } = createFakeApp({
      subscriptionmanager: {
        subscribe: (_m: unknown, _u: unknown, _e: unknown, cb: (d: Delta) => void) => (callback = cb),
      },
    })
    const { d, errors } = deps({
      sampler: {
        schemaVersion: 2,
        onValue: () => {
          throw new Error('boom')
        },
        onTimedOut: () => {},
        sample: () => {},
        takeRecord: () => ({ ts: '', intervalSeconds: 1, samples: 0, values: {} }),
        reset: () => {},
        movement: () => ({ sog: null, position: null }),
      },
    })
    subscribe(app, [], d)
    expect(() => callback?.(delta([{ path: 'navigation.speedOverGround', value: 2 }]))).not.toThrow()
    expect(errors).toHaveLength(1)
  })
})
