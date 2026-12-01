import { describe, expect, it } from 'vitest'
import { SCALAR_PATHS, subscriptionPaths } from '../src/paths'
import { SnapshotSampler } from '../src/sampler'

const NOW = new Date('2026-12-01T10:00:00.000Z')
const STALE_MS = 60_000

function sampler(batteryIds: string[] = []) {
  return new SnapshotSampler({ stalenessMs: STALE_MS, batteryIds })
}

describe('SnapshotSampler', () => {
  it('records every known key as null when nothing was received', () => {
    const r = sampler().takeRecord(NOW, 0)
    expect(r.ts).toBe('2026-12-01T10:00:00.000Z')
    for (const p of SCALAR_PATHS) expect(r.values[p]).toBeNull()
    expect(r.values['navigation.position']).toBeNull()
    expect(r.values['navigation.attitude.roll']).toBeNull()
    expect(r.values['navigation.attitude.pitch']).toBeNull()
    expect(Object.keys(r.values)).toHaveLength(SCALAR_PATHS.length + 3)
  })

  it('records fresh scalar values in raw SI units', () => {
    const s = sampler()
    s.onValue('navigation.speedOverGround', 3.12, 1000)
    s.onValue('environment.wind.speedTrue', 5.9, 1000)
    s.onValue('environment.wind.directionTrue', 4.712, 1000)
    s.onValue('environment.depth.belowSurface', 12.4, 1000)
    const r = s.takeRecord(NOW, 30_000)
    expect(r.values['navigation.speedOverGround']).toBe(3.12)
    expect(r.values['environment.wind.speedTrue']).toBe(5.9)
    expect(r.values['environment.wind.directionTrue']).toBe(4.712)
    expect(r.values['environment.depth.belowSurface']).toBe(12.4)
  })

  it('keeps the latest value', () => {
    const s = sampler()
    s.onValue('navigation.headingTrue', 1.0, 1000)
    s.onValue('navigation.headingTrue', 1.5, 2000)
    expect(s.takeRecord(NOW, 3000).values['navigation.headingTrue']).toBe(1.5)
  })

  it('stores null for values older than the staleness limit', () => {
    const s = sampler()
    s.onValue('navigation.speedThroughWater', 3.0, 0)
    expect(s.takeRecord(NOW, STALE_MS).values['navigation.speedThroughWater']).toBe(3.0)
    expect(s.takeRecord(NOW, STALE_MS + 1).values['navigation.speedThroughWater']).toBeNull()
  })

  it('stores null once the server reports a source timed out', () => {
    const s = sampler()
    s.onValue('environment.depth.belowTransducer', 11.9, 1000)
    s.onTimedOut('environment.depth.belowTransducer')
    expect(s.takeRecord(NOW, 1001).values['environment.depth.belowTransducer']).toBeNull()
  })

  it('turns non-numeric, NaN and Infinity into null without throwing', () => {
    const s = sampler()
    s.onValue('navigation.speedOverGround', 'fast', 1)
    s.onValue('navigation.headingTrue', NaN, 1)
    s.onValue('navigation.headingMagnetic', Infinity, 1)
    s.onValue('environment.wind.angleApparent', { x: 1 }, 1)
    s.onValue('environment.depth.belowSurface', null, 1) // echosounder lost bottom
    const v = s.takeRecord(NOW, 2).values
    expect(v['navigation.speedOverGround']).toBeNull()
    expect(v['navigation.headingTrue']).toBeNull()
    expect(v['navigation.headingMagnetic']).toBeNull()
    expect(v['environment.wind.angleApparent']).toBeNull()
    expect(v['environment.depth.belowSurface']).toBeNull()
  })

  it('ignores unknown paths', () => {
    const s = sampler()
    s.onValue('environment.water.temperature', 290, 1)
    expect(s.takeRecord(NOW, 2).values).not.toHaveProperty('environment.water.temperature')
  })

  describe('position', () => {
    it('records latitude/longitude only', () => {
      const s = sampler()
      s.onValue('navigation.position', { latitude: 54.3233, longitude: 10.1394, altitude: 2 }, 1)
      expect(s.takeRecord(NOW, 2).values['navigation.position']).toEqual({ latitude: 54.3233, longitude: 10.1394 })
    })

    it('rejects invalid positions', () => {
      const s = sampler()
      for (const bad of [{ latitude: 91, longitude: 0 }, { latitude: 1 }, 'x', null]) {
        s.onValue('navigation.position', bad, 1)
        expect(s.takeRecord(NOW, 2).values['navigation.position']).toBeNull()
      }
    })
  })

  describe('attitude', () => {
    it('splits navigation.attitude into roll and pitch', () => {
      const s = sampler()
      s.onValue('navigation.attitude', { roll: 0.21, pitch: -0.02, yaw: 0.1 }, 1)
      const v = s.takeRecord(NOW, 2).values
      expect(v['navigation.attitude.roll']).toBe(0.21)
      expect(v['navigation.attitude.pitch']).toBe(-0.02)
      expect(v).not.toHaveProperty('navigation.attitude.yaw')
    })

    it('updates only the components present in a partial update', () => {
      const s = sampler()
      s.onValue('navigation.attitude', { roll: 0.2, pitch: 0.05 }, 1000)
      s.onValue('navigation.attitude', { roll: 0.3 }, 50_000)
      const v = s.takeRecord(NOW, 70_000).values
      expect(v['navigation.attitude.roll']).toBe(0.3)
      expect(v['navigation.attitude.pitch']).toBeNull() // pitch last seen at 1000 → stale
    })

    it('clears both on a null attitude or timeout', () => {
      const s = sampler()
      s.onValue('navigation.attitude', { roll: 0.2, pitch: 0.05 }, 1)
      s.onValue('navigation.attitude', null, 2)
      expect(s.takeRecord(NOW, 3).values['navigation.attitude.roll']).toBeNull()
      s.onValue('navigation.attitude', { roll: 0.2, pitch: 0.05 }, 4)
      s.onTimedOut('navigation.attitude')
      const v = s.takeRecord(NOW, 5).values
      expect(v['navigation.attitude.roll']).toBeNull()
      expect(v['navigation.attitude.pitch']).toBeNull()
    })
  })

  describe('batteries', () => {
    it('records every battery seen when no ids are configured', () => {
      const s = sampler()
      s.onValue('electrical.batteries.house.voltage', 12.84, 1)
      s.onValue('electrical.batteries.house.current', -4.2, 1)
      s.onValue('electrical.batteries.house.capacity.stateOfCharge', 0.87, 1)
      s.onValue('electrical.batteries.starter.voltage', 12.71, 1)
      const v = s.takeRecord(NOW, 2).values
      expect(v['electrical.batteries.house.voltage']).toBe(12.84)
      expect(v['electrical.batteries.house.current']).toBe(-4.2)
      expect(v['electrical.batteries.house.capacity.stateOfCharge']).toBe(0.87)
      expect(v['electrical.batteries.starter.voltage']).toBe(12.71)
      expect(v['electrical.batteries.starter.current']).toBeNull()
      expect(v['electrical.batteries.starter.capacity.stateOfCharge']).toBeNull()
    })

    it('keeps a seen battery in the record (as null) after it goes stale', () => {
      const s = sampler()
      s.onValue('electrical.batteries.0.voltage', 12.5, 0)
      const v = s.takeRecord(NOW, STALE_MS + 1).values
      expect(v).toHaveProperty('electrical.batteries.0.voltage', null)
    })

    it('records only configured ids, always present even if never seen', () => {
      const s = sampler(['house', 'bow'])
      s.onValue('electrical.batteries.house.voltage', 12.8, 1)
      s.onValue('electrical.batteries.starter.voltage', 12.7, 1)
      const v = s.takeRecord(NOW, 2).values
      expect(v['electrical.batteries.house.voltage']).toBe(12.8)
      expect(v).toHaveProperty('electrical.batteries.bow.voltage', null)
      expect(v).not.toHaveProperty('electrical.batteries.starter.voltage')
    })

    it('ignores other battery fields', () => {
      const s = sampler()
      s.onValue('electrical.batteries.house.temperature', 300, 1)
      s.onValue('electrical.batteries.house.capacity.remaining', 1000, 1)
      expect(Object.keys(s.takeRecord(NOW, 2).values).filter((k) => k.startsWith('electrical'))).toEqual([])
    })
  })
})

describe('subscriptionPaths', () => {
  it('uses a wildcard for batteries when no ids are configured', () => {
    const p = subscriptionPaths([])
    expect(p).toContain('electrical.batteries.*')
    expect(p).toContain('navigation.attitude')
    expect(p).toContain('navigation.datetime')
    expect(p).toContain('environment.wind.speedTrue')
    expect(p).not.toContain('environment.wind.speedTrueWater')
  })

  it('lists explicit battery paths when ids are configured', () => {
    const p = subscriptionPaths(['house'])
    expect(p).not.toContain('electrical.batteries.*')
    expect(p).toEqual(
      expect.arrayContaining([
        'electrical.batteries.house.voltage',
        'electrical.batteries.house.current',
        'electrical.batteries.house.capacity.stateOfCharge',
      ]),
    )
  })
})
