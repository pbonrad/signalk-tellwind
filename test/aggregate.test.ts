import { describe, expect, it } from 'vitest'
import { CircularAccumulator, LinearAccumulator, round4 } from '../src/aggregate'

const deg = (d: number) => (d * Math.PI) / 180
const toDeg = (r: number) => (r * 180) / Math.PI

function circular(degrees: number[], signed = false) {
  const a = new CircularAccumulator(signed)
  for (const d of degrees) a.add(deg(d))
  return a.summary()!
}

describe('round4', () => {
  it('rounds to 4 decimals and never returns -0', () => {
    expect(round4(3.14159265)).toBe(3.1416)
    expect(round4(-0.00001)).toBe(0)
    expect(Object.is(round4(-0.00001), -0)).toBe(false)
  })
})

describe('LinearAccumulator', () => {
  it('is null without samples', () => {
    expect(new LinearAccumulator().summary()).toBeNull()
  })

  it('computes avg, min, max and n', () => {
    const a = new LinearAccumulator()
    for (const x of [2, 4, 3, 7, 4]) a.add(x)
    expect(a.summary()).toEqual({ avg: 4, min: 2, max: 7, n: 5 })
  })

  it('handles negative values (port heel, discharge current)', () => {
    const a = new LinearAccumulator()
    for (const x of [-4.2, -6.8, -3.9]) a.add(x)
    expect(a.summary()).toEqual({ avg: -4.9667, min: -6.8, max: -3.9, n: 3 })
  })

  it('keeps min <= avg <= max despite float error', () => {
    const a = new LinearAccumulator()
    for (let i = 0; i < 300; i++) a.add(0.1)
    const s = a.summary()!
    expect(s.min).toBe(0.1)
    expect(s.avg).toBe(0.1)
    expect(s.max).toBe(0.1)
  })
})

describe('CircularAccumulator', () => {
  it('is null without samples', () => {
    expect(new CircularAccumulator(false).summary()).toBeNull()
  })

  it('averages across north: 350° and 10° → 0°, not 180°', () => {
    const s = circular([350, 10])
    expect(s.mean).toBe(0)
    expect(s.spread).toBeCloseTo(1 - Math.cos(deg(10)), 4)
  })

  it('reports 0…2π for directions', () => {
    expect(toDeg(circular([260, 280]).mean)).toBeCloseTo(270, 2)
    expect(circular([359.999]).mean).toBe(0) // would round to 2π
  })

  it('reports −π…π for wind angles (negative = port)', () => {
    expect(toDeg(circular([-40, -50], true).mean)).toBeCloseTo(-45, 2)
    // Running dead downwind, AWA flips between +179° and −179°: mean is 180°, not 0°
    expect(Math.abs(toDeg(circular([179, -179], true).mean))).toBeCloseTo(180, 2)
  })

  it('spread is 0 when steady and 1 when samples cancel out', () => {
    expect(circular([90, 90, 90]).spread).toBe(0)
    expect(circular([0, 180]).spread).toBe(1)
    expect(circular([0, 90, 180, 270]).spread).toBe(1)
  })

  it('spread grows with the swing (a tack is visible)', () => {
    const steady = circular([40, 45, 50]).spread
    const shifty = circular([20, 45, 70]).spread
    const tack = circular([45, 45, 45, 315, 315, 315]).spread
    expect(steady).toBeLessThan(shifty)
    expect(shifty).toBeLessThan(tack)
  })
})
