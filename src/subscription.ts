import type { Context, Delta, Path, ServerAPI, SubscribeMessage, Unsubscribes } from '@signalk/server-api'
import type { ClockGate } from './clock'
import { DATETIME_PATH, subscriptionPaths } from './paths'
import type { Sampler } from './sampler'

export interface SubscriptionDeps {
  sampler: Sampler
  clock: ClockGate
  batteryIds: readonly string[]
  /** Monotonic clock, same as passed to sampler.takeRecord. */
  monoNow: () => number
  /** Wall clock (Date.now). */
  wallNow: () => number
  onError: (err: unknown) => void
}

/** Route one delta to the sampler / clock gate. Never throws on odd input. */
export function handleDelta(delta: Delta, deps: SubscriptionDeps): void {
  const updates = Array.isArray(delta?.updates) ? delta.updates : []
  for (const update of updates) {
    if (!update || !('values' in update) || !Array.isArray(update.values)) continue
    for (const pv of update.values) {
      if (!pv || typeof pv.path !== 'string') continue
      if (pv.path === DATETIME_PATH) {
        deps.clock.onDatetime(pv.value, deps.wallNow())
        continue
      }
      if (pv.state?.timedOut) {
        deps.sampler.onTimedOut(pv.path)
        continue
      }
      deps.sampler.onValue(pv.path, pv.value, deps.monoNow())
    }
  }
}

/**
 * Subscribe to every path the sampler needs on the self vessel.
 * policy 'instant': we must see real updates only. 'fixed' would re-send the
 * last known value every period and make stale values look fresh.
 */
export function subscribe(app: ServerAPI, unsubscribes: Unsubscribes, deps: SubscriptionDeps): void {
  const msg: SubscribeMessage = {
    context: 'vessels.self' as Context,
    subscribe: subscriptionPaths(deps.batteryIds).map((p) => ({
      path: p as Path,
      policy: 'instant' as const,
      minPeriod: 1000,
    })),
  }
  app.subscriptionmanager.subscribe(msg, unsubscribes, deps.onError, (delta) => {
    try {
      handleDelta(delta, deps)
    } catch (err) {
      deps.onError(err)
    }
  })
}

/** Messages for these paths of the self vessel: at most one per `minPeriod` ms and path; without it every one, of every source. */
export function subscribePaths(
  app: ServerAPI,
  unsubscribes: Unsubscribes,
  paths: readonly string[],
  minPeriod: number | undefined,
  onDelta: (delta: Delta) => void,
  log: (msg: string) => void,
): void {
  const msg: SubscribeMessage = {
    context: 'vessels.self' as Context,
    subscribe: paths.map((p) => ({ path: p as Path, policy: 'instant' as const, ...(minPeriod === undefined ? {} : { minPeriod }) })),
    ...(minPeriod === undefined ? { sourcePolicy: 'all' as const } : {}), // older servers send every source anyway
  }
  const failed = (err: unknown) => log(`subscription error: ${(err as Error)?.message ?? err}`)
  app.subscriptionmanager.subscribe(msg, unsubscribes, failed, (delta) => {
    try {
      onDelta(delta)
    } catch (err) {
      failed(err)
    }
  })
}
