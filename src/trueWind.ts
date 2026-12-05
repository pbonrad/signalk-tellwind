/**
 * True wind from apparent wind, for boats where nothing in Signal K calculates it (no
 * signalk-derived-data, instruments that don't send it). Pure math, one call per second, so
 * the interval summaries (gusts included) come from true wind seconds, not from averages.
 *
 * Same vector method as signalk-derived-data: the apparent wind minus the boat's own motion.
 * No corrections for heel, mast motion, upwash or leeway, and no instrument calibration.
 */

export interface TrueWind {
  /** True wind angle, rad, −π…π (negative = port), like environment.wind.angleTrueWater. */
  angle: number
  /** True wind speed, m/s. */
  speed: number
}

const TWO_PI = 2 * Math.PI

/**
 * `awa` apparent wind angle (rad, −π…π), `aws` apparent wind speed (m/s), `boatSpeed` speed
 * through water (m/s; over ground for boats without a log). null when a value is missing.
 */
export function trueWind(awa: number | null, aws: number | null, boatSpeed: number | null): TrueWind | null {
  if (awa === null || aws === null || boatSpeed === null) return null
  const x = Math.cos(awa) * aws - boatSpeed // along the boat, forward
  const y = Math.sin(awa) * aws // across, starboard
  const speed = Math.hypot(x, y)
  // no wind at all: the angle is meaningless, keep the apparent one
  const angle = aws < 1e-9 ? awa : Math.atan2(y, x)
  return { angle, speed }
}

/** True wind direction (rad, 0…2π, where the wind comes from) = heading + true wind angle. */
export function windDirection(heading: number, twa: number): number {
  const d = (heading + twa) % TWO_PI
  return d < 0 ? d + TWO_PI : d
}
