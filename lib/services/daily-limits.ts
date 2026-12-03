import fs from 'fs'
import path from 'path'
import { services } from '@/lib/services'
import { readScalar, tuningDataDir } from '@/lib/services/tuning-writer'
import { readEnvValue } from '@/lib/services/discord-thread-gate'
import { writeFileAtomic } from '@/lib/services/atomic-file'
import { isAnyEnvLineFor, setEnvLine, unsetEnvLine } from '@/lib/surfaces/dm-allowlist'
import type { Harness } from '@/lib/types'
import { Storage } from '@/lib/services/storage'
import { DATA_DIR } from '@/lib/services/data-dir'
import { parseDotenv } from '@/lib/services/shared-vpn'
import {
  hasRestartMarker, markRestartPending, parseContainerTimes, readRestartPending,
  type ContainerTimes, type RestartPendingReason,
} from '@/lib/services/restart-pending'

/**
 * Daily limits: the per-agent spend cap and turn ceiling that the Hermes
 * gateway throttle (gateway/inbound_throttle.py) enforces. When either is
 * reached the agent stops answering until UTC midnight.
 *
 * The throttle reads both with os.getenv when it checks a message. A
 * single-profile gateway reloads the agent's .env into its environment at the
 * start of every agent turn (gateway/run.py,
 * _reload_runtime_env_preserving_config_authority), so a saved value applies
 * from the next turn without a restart. Two cases need a restart instead:
 *  - a multiplexing gateway (gateway.multiplex_profiles) never reloads .env
 *    into its environment, so it reads the limits only at start;
 *  - a removed line is not unset by the reload, so the old value stays until
 *    the container is recreated (compose's env_file is read at create).
 *
 * Usage comes from the throttle ledger at `<data dir>/throttle/ledger.json`.
 * Only the two throttle lines are ever read from or written to the .env;
 * every other line, comment and the order are kept as they are, and no other
 * value leaves this module.
 */

export const SPEND_VAR = 'GATEWAY_THROTTLE_DAILY_SPEND_USD'
export const TURNS_VAR = 'GATEWAY_THROTTLE_DAILY_TURN_CEILING'
const MULTIPLEX_VAR = 'GATEWAY_MULTIPLEX_PROFILES'

/** What the throttle uses when the line is absent. */
export const DAILY_LIMIT_DEFAULTS = { spendUsd: 10, turns: 300 } as const

export const DAILY_LIMIT_MAX = { spendUsd: 1000, turns: 10000 } as const

/** The ledger is a few dozen bytes; anything past this is not read. */
export const LEDGER_MAX_BYTES = 64 * 1024

/**
 * A saved limit: a number, null when there is no line (the default applies),
 * or 'unreadable' for a hand-edited line this page will not interpret.
 */
export type LimitValue = number | null | 'unreadable'
export type DailyLimits = { spendUsd: LimitValue; turns: LimitValue }
/** A number sets the line; null removes it. */
export type DailyLimitEdits = Partial<{ spendUsd: number | null; turns: number | null }>
export type DailyUsage = { spendUsd: number; turns: number }
/**
 * missing: no ledger yet (the throttle starts a fresh day).
 * error: a ledger the throttle cannot read. It then refuses every message
 * until the file is repaired or removed.
 * unknown: there is a ledger, but it was not read (too large to be one).
 */
export type LedgerRead =
  | { state: 'ok'; usage: DailyUsage }
  | { state: 'missing' }
  | { state: 'error' }
  | { state: 'unknown' }

type Fail = { ok: false; status: 400 | 404 | 409 | 500; error: string }

const KEYS = [['spendUsd', SPEND_VAR], ['turns', TURNS_VAR]] as const

const linesFor = (env: string, varName: string) =>
  env.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => isAnyEnvLineFor(l, varName))

// Only the plain forms this page writes are read. A value the runtime might
// read differently from what this page would show (inf, 0x10, 1_0, -1, an
// `export` or spaced line) is reported as unreadable rather than guessed at.
function readLimit(env: string, varName: string, integer: boolean): LimitValue {
  const lines = linesFor(env, varName)
  if (lines.length === 0) return null
  if (lines.some((l) => !l.startsWith(`${varName}=`))) return 'unreadable'
  const v = (readEnvValue(env, varName) ?? '').trim()
  if (v === '') return null
  if (!(integer ? /^\d+$/ : /^\d+(\.\d+)?$/).test(v)) return 'unreadable'
  return Number(v)
}

export function readDailyLimits(env: string): DailyLimits {
  return { spendUsd: readLimit(env, SPEND_VAR, false), turns: readLimit(env, TURNS_VAR, true) }
}

/** The limit in force, or null when the saved line is unreadable. */
export function effectiveLimit(saved: LimitValue, fallback: number): number | null {
  if (saved === 'unreadable') return null
  return saved ?? fallback
}

export function validateDailyLimits(edits: unknown): Fail | null {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) {
    return { ok: false, status: 400, error: 'values must be an object' }
  }
  for (const [k, v] of Object.entries(edits)) {
    if (k !== 'spendUsd' && k !== 'turns') return { ok: false, status: 400, error: `Unknown field: ${k}` }
    if (v === null || v === undefined) continue
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return { ok: false, status: 400, error: `${k} must be a number` }
    }
    if (k === 'spendUsd') {
      if (v <= 0 || v > DAILY_LIMIT_MAX.spendUsd) {
        return { ok: false, status: 400, error: `Daily spend cap must be more than $0 and at most $${DAILY_LIMIT_MAX.spendUsd}` }
      }
      if (Math.round(v * 100) / 100 !== v) {
        return { ok: false, status: 400, error: 'Daily spend cap takes at most 2 decimal places' }
      }
    } else if (!Number.isInteger(v) || v < 1 || v > DAILY_LIMIT_MAX.turns) {
      return { ok: false, status: 400, error: `Daily turn ceiling must be a whole number from 1 to ${DAILY_LIMIT_MAX.turns}` }
    }
  }
  return null
}

/** Apply edits to .env text. A value already written as asked leaves the file untouched. */
export function spliceDailyLimits(env: string, edits: DailyLimitEdits): string {
  let out = env
  for (const [k, varName] of KEYS) {
    if (!(k in edits)) continue
    const v = edits[k]
    if (v === null || v === undefined) {
      out = unsetEnvLine(out, varName)
      continue
    }
    const current = linesFor(out, varName)
    if (current.length === 1 && current[0] === `${varName}=${v}`) continue
    out = setEnvLine(out, varName, String(v), { anyForm: true })
  }
  return out
}

/**
 * Today's usage from the ledger text, held to the throttle's own checks
 * (InboundThrottle._read_ledger): a JSON object whose `day` is a string,
 * `turns` an int and `spend_usd` an int or float. Python's json reads `5.0`
 * as a float, so `turns` must be written without a fraction or exponent; a
 * JSON boolean is an int there and passes. A ledger from an earlier UTC day
 * means nothing is used today.
 */
export function parseLedger(text: string, today: string): LedgerRead {
  const sources: Record<string, string> = {}
  const reviver = (key: string, value: unknown, ctx?: { source?: string }) => {
    if (ctx?.source !== undefined && key === 'turns') sources[key] = ctx.source
    return value
  }
  let data: unknown
  try {
    data = JSON.parse(text, reviver as (key: string, value: unknown) => unknown)
  } catch {
    return { state: 'error' }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { state: 'error' }
  const { day, turns, spend_usd: spend } = data as { day?: unknown; turns?: unknown; spend_usd?: unknown }
  if (typeof day !== 'string') return { state: 'error' }
  let t: number
  if (typeof turns === 'boolean') t = Number(turns)
  else if (typeof turns === 'number' && /^-?\d+$/.test(sources.turns ?? String(turns))) t = turns
  else return { state: 'error' }
  let s: number
  if (typeof spend === 'boolean') s = Number(spend)
  else if (typeof spend === 'number') s = spend
  else return { state: 'error' }
  if (day !== today) return { state: 'ok', usage: { spendUsd: 0, turns: 0 } }
  return { state: 'ok', usage: { spendUsd: s, turns: t } }
}

function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/** Today's usage for an agent's data dir. */
export function readLedger(dataDir: string): LedgerRead {
  const file = path.join(dataDir, 'throttle', 'ledger.json')
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    if (fs.fstatSync(fd).size > LEDGER_MAX_BYTES) return { state: 'unknown' }
    const buf = Buffer.alloc(LEDGER_MAX_BYTES + 1)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    if (n > LEDGER_MAX_BYTES) return { state: 'unknown' }
    return parseLedger(buf.subarray(0, n).toString('utf-8'), utcDay())
  } catch (err) {
    // A missing ledger is a fresh day to the throttle; any other failure to
    // read it (permissions, a directory in its place) makes it refuse.
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'error' }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on'])
const FALSY = new Set(['0', 'false', 'no', 'off'])

/**
 * Whether the agent's gateway multiplexes profiles, from the same places it
 * looks (gateway/config.py): GATEWAY_MULTIPLEX_PROFILES in the .env wins when
 * it is a recognised token, else `multiplex_profiles` at the top of
 * config.yaml or under `gateway:`. A value set only in the compose file is
 * not seen here.
 */
export function readMultiplex(env: string, configYaml: string | null): boolean {
  const fromEnv = (parseDotenv(env)[MULTIPLEX_VAR] ?? '').trim().toLowerCase()
  if (TRUTHY.has(fromEnv)) return true
  if (FALSY.has(fromEnv)) return false
  if (!configYaml) return false
  const top = configYaml.split('\n').filter((l) => /^multiplex_profiles\s*:/.test(l)).at(-1)
  const raw = top !== undefined
    ? top.replace(/^multiplex_profiles\s*:/, '').replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '')
    : readScalar(configYaml, 'gateway', 'multiplex_profiles')
  return ['true', 'yes', 'on', '1'].includes((raw ?? '').toLowerCase())
}

export type DailyLimitsRead = {
  ok: true
  saved: DailyLimits
  defaults: typeof DAILY_LIMIT_DEFAULTS
  ledger: LedgerRead
  multiplex: boolean
  /** Why a saved change still waits on a restart (Swarm Map's own record). */
  restartPending: RestartPendingReason[]
}

type HarnessRef = Pick<Harness, 'id' | 'name' | 'serviceName'>

// Swarm Map's own state dir, where the restart-pending marker lives.
const stateStorage = () => new Storage(DATA_DIR)

function readConfigYaml(dataDir: string): string | null {
  try { return fs.readFileSync(path.join(dataDir, 'config.yaml'), 'utf-8') } catch { return null }
}

/** True when today's usage has reached either limit. */
function atLimit(ledger: LedgerRead, limits: DailyLimits): boolean {
  if (ledger.state !== 'ok') return false
  const spend = effectiveLimit(limits.spendUsd, DAILY_LIMIT_DEFAULTS.spendUsd)
  const turns = effectiveLimit(limits.turns, DAILY_LIMIT_DEFAULTS.turns)
  return (spend !== null && ledger.usage.spendUsd >= spend) || (turns !== null && ledger.usage.turns >= turns)
}

/**
 * Start and create times of the agents that carry a restart marker, which
 * resolve it. One docker call for all of them, none when no agent has one.
 * Never throws: unknown times leave the marker pending.
 */
export function restartTimes(harnesses: HarnessRef[]): Record<string, ContainerTimes> {
  const storage = stateStorage()
  const marked = harnesses.filter((h): h is HarnessRef & { serviceName: string } => !!h.serviceName && hasRestartMarker(storage, h.id))
  if (marked.length === 0) return {}
  try {
    const raw = services.docker.containerTimes(marked.map((h) => h.serviceName))
    return Object.fromEntries(marked.map((h) => [h.id, parseContainerTimes(raw[h.serviceName])]))
  } catch (err) {
    console.warn('[daily-limits] could not read container times:', err instanceof Error ? err.message : err)
    return {}
  }
}

/** The daily limits of a harness already in hand. Reads files, and asks docker only when a marker is stored. */
export function readDailyLimitsFor(
  harness: HarnessRef,
  times: ContainerTimes = restartTimes([harness])[harness.id] ?? null,
): DailyLimitsRead | Fail {
  const dataDir = tuningDataDir(harness)
  let env: string
  try {
    env = fs.readFileSync(path.join(dataDir, '.env'), 'utf-8')
  } catch {
    return { ok: false, status: 404, error: 'Agent .env not found' }
  }
  return {
    ok: true,
    saved: readDailyLimits(env),
    defaults: DAILY_LIMIT_DEFAULTS,
    ledger: readLedger(dataDir),
    multiplex: readMultiplex(env, readConfigYaml(dataDir)),
    restartPending: readRestartPending(stateStorage(), harness.id, times),
  }
}

export function applyDailyLimitsToHarness(
  harness: HarnessRef,
  edits: DailyLimitEdits,
  opts: { who: string; expected?: Partial<DailyLimits> },
): ({ ok: true; unchanged: boolean; saved: DailyLimits }) | Fail {
  const bad = validateDailyLimits(edits)
  if (bad) return bad
  const dataDir = tuningDataDir(harness)
  const envPath = path.join(dataDir, '.env')

  let content: string
  try {
    content = fs.readFileSync(envPath, 'utf-8')
  } catch {
    return { ok: false, status: 404, error: 'Agent .env not found' }
  }

  const before = readDailyLimits(content)
  if (opts.expected) {
    for (const [k, want] of Object.entries(opts.expected)) {
      if (k !== 'spendUsd' && k !== 'turns') continue
      if (before[k] !== (want ?? null)) {
        return { ok: false, status: 409, error: 'The daily limits changed since you loaded them. Reload and try again.' }
      }
    }
  }

  const next = spliceDailyLimits(content, edits)
  if (next === content) return { ok: true, unchanged: true, saved: before }

  // Read before the write: whether the agent is paused at the limits it runs
  // with now, and so will not reload its .env until it restarts. Skipped when
  // an earlier change still waits on a restart (the running limits may not be
  // the saved ones) or a saved value is unreadable (its running value is unknown).
  const stillPending = readRestartPending(stateStorage(), harness.id, restartTimes([harness])[harness.id] ?? null).length > 0
  const unknown = before.spendUsd === 'unreadable' || before.turns === 'unreadable'
  const paused = !stillPending && !unknown && atLimit(readLedger(dataDir), before)
  try {
    writeFileAtomic(envPath, next)
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : 'unknown error')
    return { ok: false, status: 500, error: `Could not write the agent's .env (${reason}). Nothing was changed.` }
  }
  const after = readDailyLimits(next)
  const reasons: RestartPendingReason[] = []
  if (paused) reasons.push('paused')
  if (KEYS.some(([k]) => before[k] !== null && after[k] === null)) reasons.push('cleared')
  if (readMultiplex(next, readConfigYaml(dataDir))) reasons.push('multiplex')
  markRestartPending(stateStorage(), harness.id, reasons)
  const changes = Object.fromEntries(
    KEYS.filter(([k]) => before[k] !== after[k]).map(([k, varName]) => [varName, { from: before[k], to: after[k] }]),
  )
  services.audit.append({ who: opts.who, what: 'harness.daily-limits.update', target: harness.id, meta: changes })
  return { ok: true, unchanged: false, saved: after }
}
