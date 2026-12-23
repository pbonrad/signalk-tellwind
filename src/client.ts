import { parseRetryAfter, redactUrl } from './uploader'

export interface Answer {
  status: number
  body: unknown
  retryAfterMs: number | null
}

export interface ClientOptions {
  serverUrl: string
  apiKey: string
  boatId: string
  userAgent?: string
  timeoutMs?: number
  fetch?: typeof fetch
}

/** Requests to the server's /api/v1/boat/*. Throws only when the network fails or it was stopped; the message never holds the key. */
export class BoatClient {
  private readonly base: string
  private readonly abort = new AbortController()

  constructor(private readonly o: ClientOptions) {
    this.base = o.serverUrl.replace(/\/+$/, '') + '/api/v1/boat/'
  }

  stop(): void {
    this.abort.abort()
  }

  async request(method: string, path: string, opts: { query?: Record<string, string>; body?: Record<string, unknown>; timeoutMs?: number } = {}): Promise<Answer> {
    const query = opts.body ? '' : `?${new URLSearchParams({ boatId: this.o.boatId, ...opts.query }).toString()}`
    const headers: Record<string, string> = { Authorization: `Bearer ${this.o.apiKey}`, Accept: 'application/json' }
    if (opts.body) headers['Content-Type'] = 'application/json'
    if (this.o.userAgent) headers['User-Agent'] = this.o.userAgent
    // stop + timeout by hand: AbortSignal.any needs Node 20.3
    const ctrl = new AbortController()
    const onStop = () => ctrl.abort()
    if (this.abort.signal.aborted) ctrl.abort()
    this.abort.signal.addEventListener('abort', onStop, { once: true })
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? this.o.timeoutMs ?? 30_000)
    try {
      const res = await (this.o.fetch ?? globalThis.fetch)(this.base + path + query, {
        method,
        headers,
        signal: ctrl.signal,
        ...(opts.body ? { body: JSON.stringify({ boatId: this.o.boatId, ...opts.body }) } : {}),
      })
      const text = await res.text()
      let body: unknown
      try {
        body = text ? JSON.parse(text) : undefined
      } catch {
        body = undefined
      }
      return { status: res.status, body, retryAfterMs: parseRetryAfter(res.headers.get('retry-after'), Date.now()) }
    } catch {
      throw new Error(`no answer (${redactUrl(this.base + path)})`)
    } finally {
      clearTimeout(timer)
      this.abort.signal.removeEventListener('abort', onStop)
    }
  }
}
