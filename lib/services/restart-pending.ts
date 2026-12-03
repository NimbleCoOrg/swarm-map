import type { Storage } from './storage'
import type { RestartMode } from '@/lib/types'

/**
 * Agents whose daily-limits change waits on a restart, kept in Swarm Map's
 * own data dir so the warning outlives the page that made the change.
 *
 * Reasons:
 *  - paused: the agent was at its limit when the limits changed. It runs no
 *    turn, so it never reloads its .env; any restart loads the new values.
 *  - multiplex: the gateway serves several profiles and reads the limits
 *    only at start; any restart loads the new values.
 *  - cleared: a line was removed. A restart's .env reload does not unset the
 *    variable, so only a new container (recreate, rebuild, purge) drops it.
 */
export type RestartPendingReason = 'paused' | 'multiplex' | 'cleared'

const FILE = 'daily-limits-restart.json'
type Pending = Record<string, RestartPendingReason[]>

function readAll(storage: Storage): Pending {
  const data = storage.read<unknown>(FILE, {})
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Pending) : {}
}

export function readRestartPending(storage: Storage, id: string): RestartPendingReason[] {
  const reasons = readAll(storage)[id]
  return Array.isArray(reasons) ? reasons : []
}

export function markRestartPending(storage: Storage, id: string, reasons: RestartPendingReason[]): void {
  if (reasons.length === 0) return
  const all = readAll(storage)
  all[id] = [...new Set([...(all[id] ?? []), ...reasons])]
  storage.write(FILE, all)
}

/** Call after a restart of `id` has gone through. */
export function clearRestartPendingOnRestart(storage: Storage, id: string, mode: RestartMode): void {
  const all = readAll(storage)
  if (!all[id]) return
  const left = mode === 'quick' ? all[id].filter((r) => r === 'cleared') : []
  if (left.length > 0) all[id] = left
  else delete all[id]
  storage.write(FILE, all)
}
