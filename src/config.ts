/**
 * Plugin configuration: JSON Schema for the Signal K admin UI, defaults,
 * and a tolerant parser that never throws.
 */

export interface PluginConfig {
  serverUrl: string
  apiKey: string
  intervalMinutes: number
  minuteUnderWay: boolean
  batteryIds: string[]
  stalenessSeconds: number
  batchSize: number
  maxQueuedRecords: number
  gzip: boolean
  shareRoutes: boolean
  courseControl: boolean
  advanceWaypoints: boolean
  ignoreUnknownPilot: boolean
}

export const DEFAULTS = {
  intervalMinutes: 5,
  minuteUnderWay: true,
  batteryIds: [] as string[],
  stalenessSeconds: 60,
  batchSize: 100,
  maxQueuedRecords: 20000,
  gzip: true,
  shareRoutes: true,
  courseControl: false,
  advanceWaypoints: false,
  ignoreUnknownPilot: false,
} as const

/** With a longer interval there is no record per minute under way: such a boat wants little data, and Tellwind would report it offline each time it stops. */
export const MINUTE_UP_TO = 5

export const PLUGIN_DESCRIPTION =
  'Boat-side logger for Tellwind (follow the boat). Records navigation, wind, depth, ' +
  'attitude and battery data (average, minimum and maximum every few minutes) and uploads it to your ' +
  'Tellwind server. Works offline and catches up when a connection is available.'

const SCHEMA_DESCRIPTION = [
  'The plugin reads the values below once per second. Every Interval minutes (under way every minute) it stores one record on this device with ' +
    'the average, minimum and maximum of each value (directions: average direction and how steady it was), plus the ' +
    'position at the end of the interval. ' +
    'When the server can be reached, stored records are uploaded and then deleted locally. ' +
    'Without a connection, records are kept (up to Max stored records) and uploaded later.',
  'Recorded data: speed (SOG, STW), depth (below transducer, surface and keel), heading (true, magnetic), COG, position, ' +
    'wind (AWA, AWS, TWA, TWS, TWD), heel and pitch, and battery voltage, current and state of charge.',
  'True wind: when Signal K has none, the plugin calculates it every second from the apparent wind, the speed through ' +
    'water (over ground without a log) and the heading. No extra plugin is needed; values from your instruments or ' +
    'signalk-derived-data are used first.',
  'Status: the plugin status line shows the last record, the last upload and how many records are waiting. ' +
    'If the server rejects the API key, uploads stop and an error is shown until you correct the key and save.',
].join('\n\n')

export const schema = {
  type: 'object',
  title: 'Tellwind Logger',
  description: SCHEMA_DESCRIPTION,
  required: ['serverUrl', 'apiKey'],
  properties: {
    serverUrl: {
      type: 'string',
      title: 'Server URL',
      description:
        'Base address of your Tellwind server, e.g. https://tellwind.example.com. Must use https.',
    },
    apiKey: {
      type: 'string',
      title: 'API key',
      description:
        'The key issued by your Tellwind server for this boat. It is sent with every upload and never written to logs. ' +
        'Note: Signal K stores plugin settings unencrypted on this device.',
    },
    intervalMinutes: {
      type: 'number',
      title: 'Interval (minutes)',
      description: 'Length of one record: values are averaged over this time. Default 5 (about 290 records per day, more under way).',
      default: DEFAULTS.intervalMinutes,
      minimum: 1,
      maximum: 1440,
    },
    minuteUnderWay: {
      type: 'boolean',
      title: 'One record per minute under way',
      description:
        'A more exact track and a livelier dashboard: one record per minute while the boat moves faster than 1 kn, and until it has ' +
        'been still for 10 minutes. A day with 8 hours under way makes about 670 records instead of 290. ' +
        'Only with an interval of up to 5 minutes. Default on.',
      default: DEFAULTS.minuteUnderWay,
    },
    batteryIds: {
      type: 'array',
      title: 'Battery IDs',
      description:
        'Battery ids to record, as they appear under electrical.batteries in the Data Browser (e.g. house, starter, 0). ' +
        'Leave empty to record every battery found.',
      items: { type: 'string', title: 'Battery id' },
      default: [],
    },
    stalenessSeconds: {
      type: 'number',
      title: 'Staleness limit (seconds)',
      description:
        'A value not updated within this time stops counting towards the average instead of repeating an old ' +
        'reading, e.g. when an instrument is switched off; with no fresh reading in an interval it is recorded ' +
        'as empty. Default 60.',
      default: DEFAULTS.stalenessSeconds,
      minimum: 1,
      maximum: 86400,
    },
    batchSize: {
      type: 'number',
      title: 'Upload batch size',
      description:
        'Maximum records per upload request. Only matters when catching up after time offline. ' +
        'Lower it (25–50) for very weak connections. Default 100.',
      default: DEFAULTS.batchSize,
      minimum: 1,
      maximum: 1000,
    },
    maxQueuedRecords: {
      type: 'number',
      title: 'Max stored records',
      description:
        'Upper limit for records kept on this device while offline. When it is reached, the oldest records are deleted. ' +
        'Default 20000 (about 70 days at a 5-minute interval, 14 days of sailing without a stop at one per minute; up to about 80 MB on disk).',
      default: DEFAULTS.maxQueuedRecords,
      minimum: 10,
      maximum: 1000000,
    },
    gzip: {
      type: 'boolean',
      title: 'Compress uploads (gzip)',
      description:
        'Reduces upload size considerably. Turn off only if your server does not support it. Default on.',
      default: DEFAULTS.gzip,
    },
    shareRoutes: {
      type: 'boolean',
      title: 'Share routes with Signal K',
      description:
        "Lists Tellwind's planned routes in Signal K (e.g. in Freeboard-SK), sends routes made on board to Tellwind and " +
        'tells it which course is followed. A route deleted on one side is deleted on the other. Default on.',
      default: DEFAULTS.shareRoutes,
    },
    courseControl: {
      type: 'boolean',
      title: 'Let Tellwind start a course on the instruments',
      description:
        'With a destination set in Tellwind, its route becomes the active course in Signal K when the boat leaves, or ' +
        'when somebody presses "Send to instruments" in Tellwind, also from ashore. Other plugins (signalk-to-nmea2000) ' +
        'pass the course on to your plotter and autopilot. The plugin never engages the pilot, never replaces a course ' +
        'set on the plotter, and starts or stops nothing while the pilot is in Track mode. Tellwind is not for navigation: ' +
        'check every route on the chart. Needs "Share routes with Signal K". Default off.',
      default: DEFAULTS.courseControl,
    },
    advanceWaypoints: {
      type: 'boolean',
      title: 'Move on to the next waypoint automatically',
      description:
        'A course started by Tellwind moves on when a waypoint is reached, passed or missed, whatever mode the pilot is in. ' +
        'In Track mode the pilot may then turn the boat, and not every pilot asks first: try it with someone at the helm. ' +
        'Off: the course stays on its waypoint until somebody on board selects the next one. Default off.',
      default: DEFAULTS.advanceWaypoints,
    },
    ignoreUnknownPilot: {
      type: 'boolean',
      title: "Start courses although the pilot's mode is unknown",
      description:
        'Only for boats without an autopilot, or whose pilot does not report its mode to Signal K (steering.autopilot.state ' +
        'in the Data Browser). The plugin then cannot see Track mode: a pilot in Track mode may turn the boat when a course ' +
        'starts. Off: no course is started until the mode is known. Default off.',
      default: DEFAULTS.ignoreUnknownPilot,
    },
  },
} as const

export const uiSchema = {
  apiKey: { 'ui:widget': 'password' },
}

/** Where Signal K moves routes on itself (`autoAdvance`): that setting is locked and says why (owner's decision). */
export const schemaServerMovesOn = {
  ...schema,
  properties: {
    ...schema.properties,
    advanceWaypoints: {
      ...schema.properties.advanceWaypoints,
      description:
        'Not needed: this Signal K server moves routes on to the next waypoint itself (its setting autoAdvance), whatever mode ' +
        'the pilot is in. In Track mode the pilot may then turn the boat, and not every pilot asks first.',
    },
  },
}
export const uiSchemaServerMovesOn = { ...uiSchema, advanceWaypoints: { 'ui:disabled': true } }

export interface ParsedConfig {
  config: PluginConfig
  /** Problems that prevent the plugin from running. */
  errors: string[]
  /** Problems the plugin can run with, but the user should know about. */
  warnings: string[]
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** Parse the raw settings object from Signal K. Never throws. */
export function parseConfig(raw: unknown): ParsedConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const errors: string[] = []
  const warnings: string[] = []

  const serverUrl = typeof r.serverUrl === 'string' ? r.serverUrl.trim().replace(/\/+$/, '') : ''
  if (!serverUrl) {
    errors.push('Server URL is not set')
  } else {
    try {
      const u = new URL(serverUrl)
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        errors.push('Server URL must start with https://')
      } else if (u.protocol === 'http:') {
        warnings.push('Server URL is not https; the API key is sent unencrypted')
      }
    } catch {
      errors.push('Server URL is not a valid URL')
    }
  }

  const apiKey = typeof r.apiKey === 'string' ? r.apiKey.trim() : ''
  if (!apiKey) errors.push('API key is not set')

  const batteryIds = Array.isArray(r.batteryIds)
    ? [...new Set(r.batteryIds.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean))]
    : []

  return {
    config: {
      serverUrl,
      apiKey,
      intervalMinutes: num(r.intervalMinutes, DEFAULTS.intervalMinutes, 1, 1440),
      minuteUnderWay: typeof r.minuteUnderWay === 'boolean' ? r.minuteUnderWay : DEFAULTS.minuteUnderWay,
      batteryIds,
      stalenessSeconds: num(r.stalenessSeconds, DEFAULTS.stalenessSeconds, 1, 86400),
      batchSize: Math.floor(num(r.batchSize, DEFAULTS.batchSize, 1, 1000)),
      maxQueuedRecords: Math.floor(num(r.maxQueuedRecords, DEFAULTS.maxQueuedRecords, 10, 1000000)),
      gzip: typeof r.gzip === 'boolean' ? r.gzip : DEFAULTS.gzip,
      shareRoutes: typeof r.shareRoutes === 'boolean' ? r.shareRoutes : DEFAULTS.shareRoutes,
      courseControl: r.courseControl === true,
      // up to 0.6.0: a setting for Track mode only
      advanceWaypoints: (r.advanceWaypoints ?? r.advanceInTrackMode) === true,
      ignoreUnknownPilot: r.ignoreUnknownPilot === true,
    },
    errors,
    warnings,
  }
}
