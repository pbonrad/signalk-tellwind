/** [longitude, latitude] */
export type Coordinate = number[]

export interface Position {
  latitude: number
  longitude: number
}

export const NM = 1852
const RAD = Math.PI / 180
const METRES_PER_DEGREE = 111_195
/** Passes of a route this much (m) farther away than the nearest one count as the same spot (as on the server). */
const SAME_SPOT = NM / 2
/** The projection this close (m) to the route's first point counts as "not on the route yet". */
const AT_START = 1

export function distance(a: Position, b: Position): number {
  const [la, lb] = [a.latitude * RAD, b.latitude * RAD]
  const h = Math.sin((lb - la) / 2) ** 2 + Math.cos(la) * Math.cos(lb) * Math.sin(((b.longitude - a.longitude) * RAD) / 2) ** 2
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)))
}

export const toPosition = (c: Coordinate): Position => ({ latitude: c[1]!, longitude: c[0]! })

export interface Joining {
  /** The waypoint to steer for, zero-based in the direction sailed. */
  pointIndex: number
  /** From the boat to the nearest part of the route (m). */
  offset: number
}

/**
 * Where a boat joins a route (points in the direction sailed): the first point while it is still before the route,
 * never a short cut out of a harbour; else the end of the leg it is nearest to. Where the route passes the same spot
 * twice, the pass closest to `along` (m from the start) counts.
 */
export function joinRoute(route: readonly Coordinate[], boat: Position, along = 0): Joining {
  const cos = Math.cos(boat.latitude * RAD)
  const flat = route.map((c) => ({
    x: (((((c[0]! - boat.longitude) % 360) + 540) % 360) - 180) * cos * METRES_PER_DEGREE,
    y: (c[1]! - boat.latitude) * METRES_PER_DEGREE,
  }))
  const legs: Array<{ index: number; offset: number; along: number }> = []
  let total = 0
  for (let i = 1; i < flat.length; i++) {
    const a = flat[i - 1]!
    const b = flat[i]!
    const [dx, dy] = [b.x - a.x, b.y - a.y]
    const square = dx * dx + dy * dy
    const f = square === 0 ? 0 : Math.min(1, Math.max(0, -(a.x * dx + a.y * dy) / square))
    const length = Math.sqrt(square)
    legs.push({ index: i, offset: Math.hypot(a.x + f * dx, a.y + f * dy), along: total + f * length })
    total += length
  }
  const limit = Math.min(...legs.map((l) => l.offset)) + SAME_SPOT
  const passes: typeof legs = []
  let previous = -1
  for (const leg of legs) {
    if (leg.offset > limit) continue
    const last = passes[passes.length - 1]
    if (last && leg.index === previous + 1) {
      if (leg.offset < last.offset) passes[passes.length - 1] = leg
    } else passes.push(leg)
    previous = leg.index
  }
  const best = passes.reduce((x, y) => (Math.abs(y.along - along) < Math.abs(x.along - along) ? y : x))
  return { pointIndex: best.along <= AT_START ? 0 : best.index, offset: best.offset }
}
