import { describe, expect, it } from 'vitest'
import { joinRoute, NM } from '../src/geo'

/** [lon, lat] so many nautical miles north and east of 54° N 10° E. */
const at = (north: number, east = 0) => [10 + east / 60 / Math.cos((54 * Math.PI) / 180), 54 + north / 60]
const boat = (north: number, east = 0) => ({ latitude: at(north, east)[1]!, longitude: at(north, east)[0]! })
const route = [at(0), at(2), at(5), at(10)]

describe('joining a route', () => {
  it('before the start: the first point, never a short cut out of the harbour', () => {
    expect(joinRoute(route, boat(-0.3, 0.2)).pointIndex).toBe(0)
    // the harbour lies beside the way: a bend right behind it must not be cut
    expect(joinRoute([at(0), at(1, 1), at(2, 0)], boat(-0.2)).pointIndex).toBe(0)
  })
  it('on the way: the end of the leg the boat is on', () => {
    expect(joinRoute(route, boat(1)).pointIndex).toBe(1)
    expect(joinRoute(route, boat(3, 0.2)).pointIndex).toBe(2)
    expect(joinRoute(route, boat(12)).pointIndex).toBe(3)
    expect(joinRoute([...route].reverse(), boat(3)).pointIndex).toBe(2)
  })
  it('how far away the route is', () => {
    expect(joinRoute(route, boat(3, 6)).offset / NM).toBeCloseTo(6, 1)
  })
  it('the same spot twice: the pass the boat is on', () => {
    const outAndBack = [at(0), at(10), at(10, 0.1), at(0, 0.1)]
    expect(joinRoute(outAndBack, boat(3, 0.05), 3 * NM).pointIndex).toBe(1)
    expect(joinRoute(outAndBack, boat(3, 0.05), 17 * NM).pointIndex).toBe(3)
    const round = [at(0), at(5), at(5, 5), at(0)]
    expect(joinRoute(round, boat(-0.1)).pointIndex).toBe(0) // leaving, not arriving
  })
  it('across the date line', () => {
    expect(joinRoute([[179.9, 0], [-179.9, 0]], { latitude: 0, longitude: 179.95 }).offset).toBeLessThan(1)
  })
})
