/**
 * The path table: which Signal K paths are recorded and under which record key.
 * Values are raw SI units as delivered by Signal K.
 */

export interface Position {
  latitude: number
  longitude: number
}

export type RecordValue = number | null | Position

/** Plain numeric paths, recorded under their own path as key. */
export const SCALAR_PATHS = [
  'navigation.speedOverGround', // m/s
  'navigation.speedThroughWater', // m/s
  'environment.depth.belowSurface', // m (instrument with a waterline offset, or derived-data)
  'environment.depth.belowTransducer', // m (raw)
  'environment.depth.belowKeel', // m (instrument with a keel offset, or derived-data)
  'navigation.headingTrue', // rad
  'navigation.headingMagnetic', // rad
  'navigation.courseOverGroundTrue', // rad
  'environment.wind.angleApparent', // rad, AWA
  'environment.wind.angleTrueWater', // rad, TWA
  'environment.wind.directionTrue', // rad, TWD
  'environment.wind.speedApparent', // m/s, AWS
  'environment.wind.speedTrue', // m/s, TWS (spec has no speedTrueWater)
] as const

/** Angles: averaged as directions (circular mean) in schemaVersion 2. */
export const CIRCULAR_PATHS: ReadonlySet<string> = new Set([
  'navigation.headingTrue',
  'navigation.headingMagnetic',
  'navigation.courseOverGroundTrue',
  'environment.wind.angleApparent',
  'environment.wind.angleTrueWater',
  'environment.wind.directionTrue',
])

/** Angles relative to the bow, reported in −π…π (negative = port); others in 0…2π. */
export const SIGNED_ANGLE_PATHS: ReadonlySet<string> = new Set([
  'environment.wind.angleApparent',
  'environment.wind.angleTrueWater',
])

export const SOG_PATH = 'navigation.speedOverGround'
export const COG_PATH = 'navigation.courseOverGroundTrue'
/** Below this SOG (m/s, ≈ 0.3 kn) COG is GPS noise and is not averaged. */
export const COG_MIN_SOG = 0.15

/** `navigation.attitude` is one object {roll, pitch, yaw}; we record two parts. */
export const ATTITUDE_PATH = 'navigation.attitude'
export const ATTITUDE_KEYS = {
  roll: 'navigation.attitude.roll',
  pitch: 'navigation.attitude.pitch',
} as const

/** `navigation.position` is an object {latitude, longitude, altitude?}. */
export const POSITION_PATH = 'navigation.position'

/** Used only by the clock gate, never recorded. */
export const DATETIME_PATH = 'navigation.datetime'

/** Wind paths the sampler calculates itself when Signal K has no value (see trueWind.ts). */
export const TWA_PATH = 'environment.wind.angleTrueWater'
export const TWS_PATH = 'environment.wind.speedTrue'
export const TWD_PATH = 'environment.wind.directionTrue'
export const AWA_PATH = 'environment.wind.angleApparent'
export const AWS_PATH = 'environment.wind.speedApparent'
export const STW_PATH = 'navigation.speedThroughWater'
export const HEADING_TRUE_PATH = 'navigation.headingTrue'
export const HEADING_MAGNETIC_PATH = 'navigation.headingMagnetic'
/** Only used to turn a magnetic heading into a true one, never recorded. */
export const VARIATION_PATH = 'navigation.magneticVariation'

export const BATTERY_PREFIX = 'electrical.batteries.'
export const BATTERY_FIELDS = ['voltage', 'current', 'capacity.stateOfCharge'] as const
export type BatteryField = (typeof BATTERY_FIELDS)[number]

const BATTERY_RE = /^electrical\.batteries\.([^.]+)\.(voltage|current|capacity\.stateOfCharge)$/

export function batteryKey(id: string, field: BatteryField): string {
  return `${BATTERY_PREFIX}${id}.${field}`
}

/** Parse `electrical.batteries.<id>.<field>`; null for anything else. */
export function parseBatteryPath(path: string): { id: string; field: BatteryField } | null {
  const m = BATTERY_RE.exec(path)
  if (!m) return null
  return { id: m[1] as string, field: m[2] as BatteryField }
}

/** Every Signal K path the sampler needs, for the subscription. */
export function subscriptionPaths(batteryIds: readonly string[]): string[] {
  const batteries =
    batteryIds.length === 0
      ? [`${BATTERY_PREFIX}*`]
      : batteryIds.flatMap((id) => BATTERY_FIELDS.map((f) => batteryKey(id, f)))
  return [...SCALAR_PATHS, ATTITUDE_PATH, POSITION_PATH, DATETIME_PATH, VARIATION_PATH, ...batteries]
}

export function finiteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

export function toPosition(v: unknown): Position | null {
  if (!v || typeof v !== 'object') return null
  const { latitude, longitude } = v as Record<string, unknown>
  const lat = finiteNumber(latitude)
  const lon = finiteNumber(longitude)
  if (lat === null || lon === null) return null
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null
  return { latitude: lat, longitude: lon }
}
