import { redactUrl } from './uploader'

export const VESSEL_PATH = '/api/v1/vessel'

/** What Signal K knows about the vessel (Server → Settings → Vessel); lengths in metres. */
export interface VesselDetails {
  mmsi?: string
  callsign?: string
  length?: number
  beam?: number
  draft?: number
  airHeight?: number
}

/** Signal K keeps some of these as plain values and some as `{value: …}` nodes; this unwraps both. */
function unwrap(node: unknown): unknown {
  if (node && typeof node === 'object' && 'value' in node) return (node as { value: unknown }).value
  return node
}

function positive(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
}

function text(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isInteger(v)) return String(v)
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

/**
 * Reads the vessel's details from Signal K: `mmsi`, `communication.callsignVhf`,
 * `design.length` (overall), `design.beam`, `design.draft` (maximum), `design.airHeight`.
 * Missing or odd values are left out.
 */
export function readVessel(getSelfPath: (path: string) => unknown): VesselDetails {
  const get = (p: string): unknown => {
    try {
      return unwrap(getSelfPath(p))
    } catch {
      return undefined
    }
  }
  const sub = (v: unknown, key: string): unknown => (v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : v)
  const out: VesselDetails = {}
  const mmsi = text(get('mmsi'))
  if (mmsi && /^\d{9}$/.test(mmsi)) out.mmsi = mmsi
  const callsign = text(get('communication.callsignVhf'))
  if (callsign) out.callsign = callsign
  const length = positive(sub(get('design.length'), 'overall'))
  if (length) out.length = length
  const beam = positive(get('design.beam'))
  if (beam) out.beam = beam
  const draft = positive(sub(get('design.draft'), 'maximum'))
  if (draft) out.draft = draft
  const airHeight = positive(get('design.airHeight'))
  if (airHeight) out.airHeight = airHeight
  return out
}

export interface VesselReporterOptions {
  serverUrl: string
  apiKey: string
  boatId: string
  read: () => VesselDetails
  userAgent?: string
  /** How often Signal K's settings are read again (they change rarely; reading is local). */
  checkMs?: number
  /** First check after the start. */
  firstMs?: number
  timeoutMs?: number
  fetch?: typeof fetch
  log?: (msg: string) => void
}

/**
 * Sends the vessel's details to the server after a start and whenever they change. Best effort:
 * failures are retried at the next check; an older server without the endpoint (404) or a
 * rejected key (401/403, the uploader shows that) ends it until the plugin restarts.
 */
export class VesselReporter {
  private readonly o: Required<Omit<VesselReporterOptions, 'userAgent'>> & Pick<VesselReporterOptions, 'userAgent'>
  private readonly url: string
  private timer: NodeJS.Timeout | null = null
  private sent: string | null = null
  private done = false
  private readonly abort = new AbortController()

  constructor(opts: VesselReporterOptions) {
    this.o = { checkMs: 10 * 60_000, firstMs: 10_000, timeoutMs: 30_000, fetch: globalThis.fetch, log: () => {}, ...opts }
    this.url = opts.serverUrl.replace(/\/+$/, '') + VESSEL_PATH
  }

  start(): void {
    this.schedule(this.o.firstMs)
  }

  stop(): void {
    this.done = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.abort.abort()
  }

  /** One check: reads Signal K and sends when it differs from what the server last accepted. */
  async check(): Promise<void> {
    if (this.done) return
    const details = this.o.read()
    const body = JSON.stringify({ boatId: this.o.boatId, ...details })
    if (body === this.sent) return
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.o.apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    if (this.o.userAgent) headers['User-Agent'] = this.o.userAgent
    const timeout = AbortSignal.timeout(this.o.timeoutMs)
    const signal = AbortSignal.any ? AbortSignal.any([timeout, this.abort.signal]) : timeout
    let status: number
    try {
      const res = await this.o.fetch(this.url, { method: 'PUT', headers, body, signal })
      await res.text().catch(() => '')
      status = res.status
    } catch {
      this.o.log(`vessel details not sent (network), retrying later (${redactUrl(this.url)})`)
      return
    }
    if (status >= 200 && status < 300) {
      this.sent = body
      this.o.log(`vessel details sent: ${Object.keys(details).join(', ') || 'none set in Signal K'}`)
    } else if (status === 404 || status === 401 || status === 403) {
      this.done = true
      this.o.log(`vessel details: HTTP ${status}, not sent again until restart${status === 404 ? ' (server older than Tellwind 0.9)' : ''}`)
    } else {
      this.o.log(`vessel details: HTTP ${status}, retrying later`)
    }
  }

  private schedule(ms: number): void {
    if (this.done) return
    this.timer = setTimeout(() => {
      void this.check().finally(() => this.schedule(this.o.checkMs))
    }, ms)
    this.timer.unref?.()
  }
}
