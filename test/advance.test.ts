import { describe, expect, it } from 'vitest'
import { Advance } from '../src/advance'

/** Metres east and north of 54° N 10° E as [longitude, latitude]. */
const at = (x: number, y: number) => [10 + x / (111_120 * Math.cos((54 * Math.PI) / 180)), 54 + y / 111_120]
const boatAt = (x: number, y: number) => ({ longitude: at(x, y)[0]!, latitude: at(x, y)[1]! })

/** Sails straight from point to point, a fix every 10 m; the waypoint steered for at the end. */
function sail(route: number[][], way: number[][], index = 1): number {
  const advance = new Advance()
  const points = route.map(([x, y]) => at(x!, y!))
  let fix = 0
  for (let i = 1; i < way.length; i++) {
    const [[ax, ay], [bx, by]] = [way[i - 1]!, way[i]!] as [[number, number], [number, number]]
    const steps = Math.ceil(Math.hypot(bx - ax, by - ay) / 10)
    for (let s = 0; s <= steps; s++) index = advance.next('r', points, index, null, boatAt(ax + ((bx - ax) * s) / steps, ay + ((by - ay) * s) / steps), fix++)
  }
  return index
}

const north = [[0, 0], [0, 5000], [0, 20_000]]
const corner = [[0, 0], [0, 5000], [8000, 5000], [8000, 9000]]

describe('moving on to the next waypoint', () => {
  it('reached: within 0.05 nm', () => {
    expect(sail(north, [[0, 100], [0, 4880]])).toBe(1)
    expect(sail(north, [[0, 100], [0, 4950]])).toBe(2)
  })

  it('passed a little to the side', () => {
    expect(sail(north, [[300, 100], [300, 4980]])).toBe(1)
    expect(sail(north, [[300, 100], [300, 5060]])).toBe(2)
  })

  it('missed by far: once it falls behind and the next comes closer', () => {
    expect(sail(north, [[1500, 100], [1500, 4900]])).toBe(1)
    expect(sail(north, [[1500, 100], [1500, 6500]])).toBe(2)
  })

  it('the corner cut: never abeam of the waypoint, but on the next leg', () => {
    expect(sail(corner, [[0, 1000], [2500, 4700]])).toBe(2)
  })

  it('tacking towards it: a tack away from it is no miss, though the next one comes closer', () => {
    // from 2 km short, heading north-east past the bearing where the waypoint gets farther away again
    expect(sail(north, [[0, 1000], [-1500, 2500], [1900, 4700]])).toBe(1)
  })

  it('turning back is no miss', () => {
    expect(sail(north, [[0, 1000], [0, 4000], [0, 1500]])).toBe(1)
  })

  it('short legs in a channel: one after the other, none cut', () => {
    const channel = [[0, 0], [0, 60], [60, 60], [60, 120], [600, 120]]
    expect(sail(channel, [[0, 5], [0, 25]])).toBe(1)
    expect(sail(channel, [[0, 5], [0, 60], [25, 60]])).toBe(2)
    expect(sail(channel, [[0, 5], [0, 60], [60, 60], [60, 120], [150, 120]])).toBe(4)
  })

  it('out and back: the turning point is not skipped, nor is the way back taken for done', () => {
    const back = [[0, 0], [0, 5000], [0, 100]]
    expect(sail(back, [[0, 200], [0, 4500]])).toBe(1)
    expect(sail(back, [[0, 200], [0, 5000], [0, 4000]])).toBe(2)
  })

  it('never beyond the last one', () => {
    expect(sail(north, [[0, 100], [0, 21_000]])).toBe(2)
  })

  describe('a waypoint selected on board, already behind the boat', () => {
    /** Reaches the first waypoint, sails on, selects it again, then sails `way`. */
    const back = (way: number[][], from: [number, number] = [0, 5800]) => {
      const advance = new Advance()
      const points = north.map(([x, y]) => at(x!, y!))
      let fix = 0
      let index = 1
      const go = (path: number[][]) => {
        for (let i = 1; i < path.length; i++) {
          const [[ax, ay], [bx, by]] = [path[i - 1]!, path[i]!] as [[number, number], [number, number]]
          const steps = Math.ceil(Math.hypot(bx - ax, by - ay) / 10)
          for (let s = 0; s <= steps; s++) index = advance.next('r', points, index, null, boatAt(ax + ((bx - ax) * s) / steps, ay + ((by - ay) * s) / steps), fix++)
        }
      }
      go([[0, 100], from])
      expect(index).toBe(2)
      index = 1
      go([from, ...way])
      return index
    }

    it('stays while the boat sails on, turns and tacks back to it', () => {
      expect(back([[0, 6500], [600, 6200], [-500, 5600], [200, 5300]])).toBe(1)
    })

    it('done once the boat is there', () => {
      expect(back([[0, 5050]])).toBe(2)
    })

    it('done when it is passed from before again', () => {
      expect(back([[600, 5500], [300, 4500]])).toBe(1)
      expect(back([[600, 5500], [300, 4500], [300, 5100]])).toBe(2)
    })

    it('selected while still beside it: the boat has to leave and come back', () => {
      expect(back([[0, 5010]], [0, 5040])).toBe(1)
      expect(back([[0, 5300], [0, 5020]], [0, 5040])).toBe(2)
    })
  })
})
