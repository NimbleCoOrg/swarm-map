import type { Storage } from './storage'

/**
 * Agents whose daily-limits change waits on a restart, kept in Swarm Map's
 * own data dir so the warning outlives the page that made the change.
 *
 * A reason resolves itself; nothing clears it. Each is stored with when it
 * was marked, and a read compares that with the agent's container:
 *  - paused: the agent was at its limit when the limits changed. It runs no
 *    turn, so it never reloads its .env. Resolved once the container has
 *    started since, or on a later UTC day (the ledger rolls over and the
 *    next turn reloads the .env).
 *  - multiplex: the gateway serves several profiles and reads the limits
 *    only at start. Resolved once the container has started since.
 *  - cleared: a line was removed. A reload does not unset the variable, so
 *    only a new container drops it. Resolved once the container was created
 *    since.
 * A restart that fails, or one done outside Swarm Map, is judged by what the
 * container did. When the container's times are unknown, the reason stays
 * pending.
 */
export type RestartPendingReason = 'paused' | 'multiplex' | 'cleared'
const REASONS: readonly string[] = ['paused', 'multiplex', 'cleared']

type Entry = { reason: RestartPendingReason; markedAt: number; day?: string }
type Store = Record<string, Entry[]>

/** The container's start and create times (ms), when known. */
export type ContainerTimes = { startedAt?: number; createdAt?: number } | null

const FILE = 'daily-limits-restart.json'
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

function isEntry(e: unknown): e is Entry {
  if (!e || typeof e !== 'object') return false
  const x = e as Record<string, unknown>
  return typeof x.reason === 'string' && REASONS.includes(x.reason)
    && typeof x.markedAt === 'number' && Number.isFinite(x.markedAt)
    && (x.day === undefined || typeof x.day === 'string')
}

// Only arrays of known entries survive; anything else in the file is dropped.
function readStore(storage: Storage): Store {
  try {
    const data = storage.read<unknown>(FILE, {})
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    const out: Store = {}
    for (const [id, entries] of Object.entries(data)) {
      if (Array.isArray(entries)) out[id] = entries.filter(isEntry)
    }
    return out
  } catch (err) {
    console.warn('[restart-pending] could not read the marker store:', err instanceof Error ? err.message : err)
    return {}
  }
}

function resolved(e: Entry, times: ContainerTimes, now: number): boolean {
  if (e.reason === 'paused' && e.day !== undefined && e.day !== utcDay(now)) return true
  const at = e.reason === 'cleared' ? times?.createdAt : times?.startedAt
  return at !== undefined && at > e.markedAt
}

/** Whether anything is stored for the agent, resolved or not. Needs no container call. */
export function hasRestartMarker(storage: Storage, id: string): boolean {
  return (readStore(storage)[id] ?? []).length > 0
}

/** The reasons still pending for an agent. Never throws. */
export function readRestartPending(storage: Storage, id: string, times: ContainerTimes, now = Date.now()): RestartPendingReason[] {
  const entries = (readStore(storage)[id] ?? []).filter((e) => !resolved(e, times, now))
  return [...new Set(entries.map((e) => e.reason))]
}

/** Record reasons for an agent; a reason marked again takes the new time. Never throws. */
export function markRestartPending(storage: Storage, id: string, reasons: RestartPendingReason[], now = Date.now()): void {
  if (reasons.length === 0) return
  try {
    const all = readStore(storage)
    const kept = (all[id] ?? []).filter((e) => !reasons.includes(e.reason))
    all[id] = [...kept, ...reasons.map((reason) => ({
      reason,
      markedAt: now,
      ...(reason === 'paused' ? { day: utcDay(now) } : {}),
    }))]
    storage.write(FILE, all)
  } catch (err) {
    console.warn('[restart-pending] could not record a pending restart:', err instanceof Error ? err.message : err)
  }
}

/** Container times from a docker inspect result, in ms. */
export function parseContainerTimes(state: { startedAt?: string; createdAt?: string } | null | undefined): ContainerTimes {
  if (!state) return null
  const ms = (s?: string) => {
    const t = s ? Date.parse(s) : NaN
    // Docker reports a container that never started as year 1.
    return Number.isFinite(t) && t > 0 ? t : undefined
  }
  return { startedAt: ms(state.startedAt), createdAt: ms(state.createdAt) }
}
