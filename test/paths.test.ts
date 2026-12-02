import { describe, expect, it } from 'vitest'
import { subscriptionPaths } from '../src/paths'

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
