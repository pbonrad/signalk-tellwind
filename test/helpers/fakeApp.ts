import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Delta, ServerAPI, SubscribeMessage } from '@signalk/server-api'

export interface FakeApp {
  app: ServerAPI
  statuses: string[]
  errors: string[]
  logs: string[]
  dataDir: string
  subscriptions: SubscribeMessage[]
  /** Number of currently active subscriptions. */
  activeSubscriptions(): number
  /** Deliver a delta to every active subscriber. */
  emit(values: Array<{ path: string; value: unknown }>): void
  /** Deliver a delta as it is. */
  deliver(delta: Delta): void
  lastStatus(): string | undefined
  lastError(): string | undefined
}

/** Minimal stand-in for the Signal K ServerAPI. */
export function createFakeApp(overrides: Partial<Record<string, unknown>> = {}): FakeApp {
  const statuses: string[] = []
  const errors: string[] = []
  const logs: string[] = []
  const subscriptions: SubscribeMessage[] = []
  const callbacks = new Set<(d: Delta) => void>()
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-app-'))

  const debug = Object.assign((msg: unknown, ...args: unknown[]) => logs.push([msg, ...args].join(' ')), {
    enabled: true,
  })
  const app = {
    selfId: 'urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000000',
    setPluginStatus: (msg: string) => statuses.push(msg),
    setPluginError: (msg: string) => errors.push(msg),
    debug,
    error: (msg: string) => logs.push(`ERROR ${msg}`),
    getDataDirPath: () => dataDir,
    subscriptionmanager: {
      subscribe: (msg: SubscribeMessage, unsubs: Array<() => void>, _err: unknown, cb: (d: Delta) => void) => {
        subscriptions.push(msg)
        callbacks.add(cb)
        unsubs.push(() => callbacks.delete(cb))
      },
    },
    ...overrides,
  } as unknown as ServerAPI

  return {
    app,
    statuses,
    errors,
    logs,
    dataDir,
    subscriptions,
    activeSubscriptions: () => callbacks.size,
    emit(values) {
      const delta = { context: 'vessels.self', updates: [{ $source: 'test', values }] } as unknown as Delta
      for (const cb of callbacks) cb(delta)
    },
    deliver(delta) {
      for (const cb of [...callbacks]) cb(delta)
    },
    lastStatus: () => statuses[statuses.length - 1],
    lastError: () => errors[errors.length - 1],
  }
}
