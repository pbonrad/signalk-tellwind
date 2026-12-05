import { describe, expect, it } from 'vitest'
import { AggregatingSampler } from '../src/sampler'
import { calculatedNote } from '../src/status'
import { trueWind, windDirection } from '../src/trueWind'

const DEG = Math.PI / 180

describe('trueWind (pure)', () => {
  it('matches signalk-derived-data for the same inputs', () => {
    const tw = trueWind(0.5, 5, 3)!
    expect(tw.angle).toBeCloseTo(1.0459686742419587, 12)
    expect(tw.speed).toBeCloseTo(2.769931974487608, 12)
  })

  it('standing still: true = apparent; port stays negative; no wind keeps the angle', () => {
    expect(trueWind(-1.2, 6, 0)).toEqual({ angle: -1.2, speed: 6 })
    expect(trueWind(-0.6, 8, 3)!.angle).toBeLessThan(0)
    expect(trueWind(0.3, 0, 2)!.angle).toBe(0.3)
    expect(trueWind(null, 5, 3)).toBeNull()
    expect(trueWind(0.5, 5, null)).toBeNull()
  })

  it('motoring head to wind in calm air: the apparent wind is all boat speed', () => {
    const tw = trueWind(0, 3, 3)!
    expect(tw.speed).toBeCloseTo(0, 12)
  })

  it('direction = heading + angle, 0…2π', () => {
    expect(windDirection(350 * DEG, 20 * DEG) / DEG).toBeCloseTo(10)
    expect(windDirection(10 * DEG, -30 * DEG) / DEG).toBeCloseTo(340)
  })
})

const opts = { stalenessMs: 60_000, batteryIds: [], intervalSeconds: 300 }
const END = new Date('2026-12-01T10:05:00.000Z')

/** Feed the same values every second for `seconds`, then take the record. */
function record(values: Record<string, number>, seconds = 10) {
  const s = new AggregatingSampler(opts)
  for (let i = 0; i < seconds; i++) {
    for (const [path, v] of Object.entries(values)) s.onValue(path, v, i * 1000)
    s.sample(i * 1000)
  }
  const r = s.takeRecord(END, (seconds - 1) * 1000)
  return { values: r.values as Record<string, any>, calculated: s.lastCalculated }
}

const APPARENT = { 'environment.wind.angleApparent': 0.5, 'environment.wind.speedApparent': 5 }

describe('sampler: true wind when Signal K has none', () => {
  it('from apparent wind and STW, the direction from the true heading', () => {
    const { values, calculated } = record({ ...APPARENT, 'navigation.speedThroughWater': 3, 'navigation.headingTrue': 1 })
    expect(values['environment.wind.angleTrueWater'].mean).toBeCloseTo(1.046, 3)
    expect(values['environment.wind.speedTrue']).toMatchObject({ avg: 2.7699, n: 10 })
    expect(values['environment.wind.directionTrue'].mean).toBeCloseTo(2.046, 3)
    expect(calculated).toEqual({ wind: 'stw', direction: 'true' })
  })

  it('without a log over ground; with a magnetic heading plus variation', () => {
    const { values, calculated } = record({
      ...APPARENT,
      'navigation.speedOverGround': 3,
      'navigation.headingMagnetic': 1,
      'navigation.magneticVariation': 0.05,
    })
    expect(values['environment.wind.speedTrue'].avg).toBeCloseTo(2.77, 2)
    expect(values['environment.wind.directionTrue'].mean).toBeCloseTo(2.096, 3)
    expect(values['navigation.magneticVariation']).toBeUndefined() // only used, not recorded
    expect(calculated).toEqual({ wind: 'sog', direction: 'magnetic' })
  })

  it('no heading: no direction (course over ground is not used)', () => {
    const { values, calculated } = record({ ...APPARENT, 'navigation.speedThroughWater': 3, 'navigation.courseOverGroundTrue': 1 })
    expect(values['environment.wind.speedTrue']).not.toBeNull()
    expect(values['environment.wind.directionTrue']).toBeNull()
    expect(calculated).toEqual({ wind: 'stw' })
  })

  it("Signal K's own values win, each on its own", () => {
    const { values, calculated } = record({
      ...APPARENT,
      'navigation.speedThroughWater': 3,
      'navigation.headingTrue': 1,
      'environment.wind.speedTrue': 9,
      'environment.wind.directionTrue': 4,
    })
    expect(values['environment.wind.speedTrue']).toMatchObject({ avg: 9, n: 10 }) // not mixed with the calculation
    expect(values['environment.wind.angleTrueWater'].mean).toBeCloseTo(1.046, 3) // the missing one is calculated
    expect(values['environment.wind.directionTrue'].mean).toBeCloseTo(4, 3)
    expect(calculated).toEqual({ wind: 'stw' })
  })

  it('nothing calculated when everything is there, or without apparent wind', () => {
    expect(record({ 'environment.wind.angleTrueWater': 1, 'environment.wind.speedTrue': 5, 'environment.wind.directionTrue': 2 }).calculated).toEqual({})
    const { values, calculated } = record({ 'navigation.speedThroughWater': 3, 'navigation.headingTrue': 1 })
    expect(values['environment.wind.speedTrue']).toBeNull()
    expect(calculated).toEqual({})
  })

  it('depth below keel is recorded too', () => {
    expect(record({ 'environment.depth.belowKeel': 2.5 }).values['environment.depth.belowKeel']).toMatchObject({ avg: 2.5 })
  })
})

describe('status note', () => {
  it('says what was calculated', () => {
    expect(calculatedNote({})).toBeNull()
    expect(calculatedNote({ wind: 'stw', direction: 'true' })).toBe('True wind calculated (apparent wind and STW)')
    expect(calculatedNote({ wind: 'sog', direction: 'magnetic' })).toBe('True wind calculated (apparent wind and SOG, no log, magnetic heading)')
    expect(calculatedNote({ direction: 'true' })).toBe('True wind direction calculated')
  })
})
