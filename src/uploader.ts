import { promisify } from 'node:util'
import { gzip as gzipCb } from 'node:zlib'
import type { QueuedRecord } from './queue'
import type { SampleRecord } from './sampler'

const gzip = promisify(gzipCb)

export const INGEST_PATH = '/api/v1/ingest'

/** The part of FileQueue the uploader needs. */
export interface UploadQueue {
  peekBatch(n: number): Promise<QueuedRecord[]>
  ack(ids: readonly string[]): Promise<void>
  reject(ids: readonly string[]): Promise<void>
}

export interface UploaderOptions {
  serverUrl: string
  apiKey: string
  boatId: string
  schemaVersion: number
  batchSize: number
  gzip: boolean
  queue: UploadQueue
  userAgent?: string
  /** Per-request timeout. */
  timeoutMs?: number
  /** First retry delay; doubles per consecutive failure. */
  baseBackoffMs?: number
  /** Cap for server-side failures (5xx, 429, 4xx). */
  maxBackoffMs?: number
  /** Cap for network failures (boat offline): retrying costs the server nothing. */
  maxOfflineBackoffMs?: number
  /** 400/422 attempts on the same batch before it is moved to rejected/. */
  maxBadRequestAttempts?: number
  fetch?: typeof fetch
  now?: () => number
  random?: () => number
  log?: (msg: string) => void
  /** Called whenever the state changes (for plugin status). */
  onChange?: (state: UploaderState) => void
}

export interface UploaderState {
  /** Server rejected the API key; nothing is sent until the plugin restarts. */
  authFailed: boolean
  uploading: boolean
  consecutiveFailures: number
  /** Wall-clock ms of the next retry, if backing off. */
  nextAttemptAt: number | null
  lastSuccessAt: number | null
  lastError: string | null
  /** Totals since start. */
  accepted: number
  duplicates: number
  rejected: number
  /** Current (possibly reduced after 413) batch size. */
  batchSize: number
}

export interface IngestPayload {
  schemaVersion: number
  boatId: string
  sentAt: string
  records: SampleRecord[]
}

type Outcome =
  | { kind: 'ok'; accepted: number; duplicates: number }
  | { kind: 'auth'; status: number }
  | { kind: 'tooLarge' }
  | { kind: 'badRequest'; status: number; detail: string }
  | { kind: 'retry'; reason: string; offline: boolean; retryAfterMs: number | null }

/** https://user:pass@host/x?y → https://host/x — never leak credentials into logs. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    return '<invalid url>'
  }
}

/** Retry-After as seconds or HTTP date → ms from now; null if absent/invalid. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const date = Date.parse(trimmed)
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs)
}

/** Exponential backoff with equal jitter: delay in [d/2, d], d = min(cap, base·2^(n-1)). */
export function backoffDelay(failures: number, baseMs: number, capMs: number, random: () => number): number {
  const d = Math.min(capMs, baseMs * 2 ** Math.max(0, failures - 1))
  return Math.round(d / 2 + (random() * d) / 2)
}

function networkReason(err: unknown): string {
  if ((err as Error)?.name === 'AbortError' || (err as Error)?.name === 'TimeoutError') return 'request timed out'
  const cause = (err as { cause?: { code?: unknown } })?.cause
  const code = typeof cause?.code === 'string' ? cause.code : null
  return code ? `network error (${code})` : 'network error'
}

/**
 * Uploads queued records in batches. Records are acked (deleted) only after a
 * 2xx. Retries with exponential backoff; a 401/403 latches and stops uploads.
 */
export class Uploader {
  private readonly o: Required<Omit<UploaderOptions, 'onChange' | 'userAgent'>> &
    Pick<UploaderOptions, 'onChange' | 'userAgent'>
  private readonly url: string
  private readonly s: UploaderState
  private timer: NodeJS.Timeout | null = null
  private running: Promise<void> | null = null
  private readonly abort = new AbortController()
  private stopped = false
  private badRequestBatch: { firstId: string; attempts: number } | null = null

  constructor(opts: UploaderOptions) {
    this.o = {
      timeoutMs: 60_000,
      baseBackoffMs: 30_000,
      maxBackoffMs: 30 * 60_000,
      maxOfflineBackoffMs: 5 * 60_000,
      maxBadRequestAttempts: 3,
      fetch: globalThis.fetch,
      now: Date.now,
      random: Math.random,
      log: () => {},
      ...opts,
    }
    this.url = opts.serverUrl.replace(/\/+$/, '') + INGEST_PATH
    this.s = {
      authFailed: false,
      uploading: false,
      consecutiveFailures: 0,
      nextAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      batchSize: Math.max(1, Math.floor(opts.batchSize)),
    }
  }

  get state(): Readonly<UploaderState> {
    return { ...this.s }
  }

  /**
   * Start an upload run unless one is running, we are backing off, or the key
   * was rejected. Safe to call often (e.g. after every snapshot).
   */
  kick(): void {
    if (this.stopped || this.s.authFailed || this.running) return
    if (this.s.nextAttemptAt !== null && this.o.now() < this.s.nextAttemptAt) return
    this.running = this.drain()
      .catch((err) => this.o.log(`upload run failed: ${(err as Error)?.message ?? err}`))
      .finally(() => {
        this.running = null
      })
  }

  /** Resolves when the current run (if any) has finished. For tests and shutdown. */
  async idle(): Promise<void> {
    await this.running
  }

  /** Cancel timers and any in-flight request. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.abort.abort()
    await this.running?.catch(() => {})
  }

  /** Upload batches until the queue is empty or a request fails. */
  async drain(): Promise<void> {
    this.set({ uploading: true })
    try {
      while (!this.stopped && !this.s.authFailed) {
        const batch = await this.o.queue.peekBatch(this.s.batchSize)
        if (batch.length === 0) return
        const outcome = await this.send(batch)
        if (this.stopped) return // aborted by stop(): leave the batch queued, no retry
        if (!(await this.handle(batch, outcome))) return
      }
    } finally {
      this.set({ uploading: false })
    }
  }

  /** Apply an outcome. Returns true to continue with the next batch. */
  private async handle(batch: QueuedRecord[], out: Outcome): Promise<boolean> {
    const ids = batch.map((b) => b.id)
    switch (out.kind) {
      case 'ok':
        await this.o.queue.ack(ids)
        this.badRequestBatch = null
        this.set({
          consecutiveFailures: 0,
          nextAttemptAt: null,
          lastError: null,
          lastSuccessAt: this.o.now(),
          accepted: this.s.accepted + out.accepted,
          duplicates: this.s.duplicates + out.duplicates,
        })
        return true

      case 'auth':
        this.o.log(`server rejected API key (${out.status}); uploads stopped until the configuration changes`)
        this.set({ authFailed: true, nextAttemptAt: null, lastError: `Server rejected API key (${out.status})` })
        return false

      case 'tooLarge':
        if (batch.length > 1) {
          const smaller = Math.max(1, Math.floor(batch.length / 2))
          this.o.log(`server says batch too large (413); batch size ${batch.length} → ${smaller}`)
          this.set({ batchSize: smaller })
          return true
        }
        this.o.log(`single record too large for server (413); moved ${ids[0]} to rejected/`)
        await this.rejectBatch(ids)
        return true

      case 'badRequest': {
        const first = ids[0] as string
        const attempts = this.badRequestBatch?.firstId === first ? this.badRequestBatch.attempts + 1 : 1
        this.badRequestBatch = { firstId: first, attempts }
        if (attempts >= this.o.maxBadRequestAttempts) {
          this.o.log(`server refused batch ${attempts}× (${out.status} ${out.detail}); moved ${ids.length} records to rejected/`)
          this.badRequestBatch = null
          await this.rejectBatch(ids)
          this.set({ lastError: `Server refused ${ids.length} records (${out.status}); moved to rejected/` })
          return true
        }
        this.scheduleRetry(`server refused batch (${out.status} ${out.detail})`, false, null)
        return false
      }

      case 'retry':
        this.scheduleRetry(out.reason, out.offline, out.retryAfterMs)
        return false
    }
  }

  private async rejectBatch(ids: string[]): Promise<void> {
    await this.o.queue.reject(ids)
    this.set({ rejected: this.s.rejected + ids.length })
  }

  private scheduleRetry(reason: string, offline: boolean, retryAfterMs: number | null): void {
    const failures = this.s.consecutiveFailures + 1
    const cap = offline ? this.o.maxOfflineBackoffMs : this.o.maxBackoffMs
    let delay = backoffDelay(failures, this.o.baseBackoffMs, cap, this.o.random)
    if (retryAfterMs !== null) delay = Math.max(delay, Math.min(retryAfterMs, 60 * 60_000))
    const nextAttemptAt = this.o.now() + delay
    this.o.log(`upload failed: ${reason}; retry in ${Math.round(delay / 1000)} s`)
    this.set({ consecutiveFailures: failures, nextAttemptAt, lastError: reason })
    if (this.timer) clearTimeout(this.timer)
    if (!this.stopped) {
      this.timer = setTimeout(() => {
        this.timer = null
        // Timers can fire a millisecond early; this is the retry we scheduled,
        // so it must not be swallowed by the backoff-window check in kick().
        this.s.nextAttemptAt = null
        this.kick()
      }, delay)
      this.timer.unref?.()
    }
  }

  private async send(batch: QueuedRecord[]): Promise<Outcome> {
    const payload: IngestPayload = {
      schemaVersion: this.o.schemaVersion,
      boatId: this.o.boatId,
      sentAt: new Date(this.o.now()).toISOString(),
      records: batch.map((b) => b.record),
    }
    const json = JSON.stringify(payload)
    const body = this.o.gzip ? await gzip(json) : json
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.o.apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    if (this.o.gzip) headers['Content-Encoding'] = 'gzip'
    if (this.o.userAgent) headers['User-Agent'] = this.o.userAgent

    // Combined stop + timeout signal (AbortSignal.any needs Node ≥ 20.3; we support 18).
    const ctrl = new AbortController()
    const onStop = () => ctrl.abort()
    this.abort.signal.addEventListener('abort', onStop, { once: true })
    const timeout = setTimeout(() => ctrl.abort(), this.o.timeoutMs)

    let res: Response
    let text: string
    try {
      res = await this.o.fetch(this.url, { method: 'POST', headers, body, signal: ctrl.signal })
      text = await res.text().catch(() => '')
    } catch (err) {
      return { kind: 'retry', reason: `${networkReason(err)} (${redactUrl(this.url)})`, offline: true, retryAfterMs: null }
    } finally {
      clearTimeout(timeout)
      this.abort.signal.removeEventListener('abort', onStop)
    }

    const status = res.status
    if (status >= 200 && status < 300) {
      let accepted = batch.length
      let duplicates = 0
      try {
        const parsed = JSON.parse(text) as { accepted?: unknown; duplicates?: unknown }
        if (typeof parsed.accepted === 'number') accepted = parsed.accepted
        if (typeof parsed.duplicates === 'number') duplicates = parsed.duplicates
      } catch {
        // 2xx is what counts; body is informative only.
      }
      return { kind: 'ok', accepted, duplicates }
    }
    if (status === 401 || status === 403) return { kind: 'auth', status }
    if (status === 413) return { kind: 'tooLarge' }
    if (status === 400 || status === 422) return { kind: 'badRequest', status, detail: errorDetail(text) }
    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), this.o.now())
    const hint = status === 404 ? ' — check the server URL' : ''
    return { kind: 'retry', reason: `HTTP ${status}${hint} (${redactUrl(this.url)})`, offline: false, retryAfterMs }
  }

  private set(patch: Partial<UploaderState>): void {
    Object.assign(this.s, patch)
    this.o.onChange?.(this.state)
  }
}

/** Short, single-line server error detail for logs. */
function errorDetail(text: string): string {
  try {
    const p = JSON.parse(text) as { message?: unknown; error?: unknown }
    const m = typeof p.message === 'string' ? p.message : typeof p.error === 'string' ? p.error : ''
    return m.slice(0, 200)
  } catch {
    return text.replace(/\s+/g, ' ').slice(0, 200)
  }
}
