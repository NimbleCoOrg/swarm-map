import fs from 'fs'
import path from 'path'
import { services } from '@/lib/services'
import { tuningDataDir } from '@/lib/services/tuning-writer'
import { readEnvValue } from '@/lib/services/discord-thread-gate'
import { setEnvLine, unsetEnvLine } from '@/lib/surfaces/dm-allowlist'
import type { DockerService } from '@/lib/services/docker'

/**
 * Daily limits: the per-agent spend cap and turn ceiling that the Hermes
 * gateway throttle (gateway/inbound_throttle.py) enforces. When either is
 * reached the agent stops answering until UTC midnight.
 *
 * Both are read from the agent's .env, which compose loads through env_file,
 * so a change takes effect when the container is recreated. Usage comes from
 * the throttle's ledger at `<data dir>/throttle/ledger.json`.
 *
 * Only the two throttle lines are ever read from or written to the .env;
 * every other line, comment and the order are kept as they are, and no other
 * value leaves this module.
 */

export const SPEND_VAR = 'GATEWAY_THROTTLE_DAILY_SPEND_USD'
export const TURNS_VAR = 'GATEWAY_THROTTLE_DAILY_TURN_CEILING'

/** What the throttle uses when the line is absent or unreadable. */
export const DAILY_LIMIT_DEFAULTS = { spendUsd: 10, turns: 300 } as const

export const DAILY_LIMIT_MAX = { spendUsd: 1000, turns: 10000 } as const

/** null = no line in the .env, so the throttle's default applies. */
export type DailyLimits = { spendUsd: number | null; turns: number | null }
/** A number sets the line; null removes it. */
export type DailyLimitEdits = Partial<DailyLimits>
export type DailyUsage = { spendUsd: number; turns: number }

type Fail = { ok: false; status: 400 | 404 | 409; error: string }

// The throttle's own parsing: float() / int() of the stripped value, and a
// negative falls back to the default. int() refuses "40.5", so turns must be
// digits only.
function parseSpend(raw: string | undefined): number | null {
  const v = raw?.trim()
  if (!v) return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function parseTurns(raw: string | undefined): number | null {
  const v = raw?.trim()
  if (!v || !/^[+]?\d+$/.test(v)) return null
  return Number(v)
}

export function readDailyLimits(env: string): DailyLimits {
  return {
    spendUsd: parseSpend(readEnvValue(env, SPEND_VAR)),
    turns: parseTurns(readEnvValue(env, TURNS_VAR)),
  }
}

export function validateDailyLimits(edits: DailyLimitEdits): Fail | null {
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

/** Apply edits to .env text. Unchanged values leave their lines untouched. */
export function spliceDailyLimits(env: string, edits: DailyLimitEdits): string {
  let out = env
  const lines: Array<[keyof DailyLimits, string]> = [['spendUsd', SPEND_VAR], ['turns', TURNS_VAR]]
  for (const [k, varName] of lines) {
    if (!(k in edits)) continue
    const v = edits[k]
    if (v === null || v === undefined) out = unsetEnvLine(out, varName)
    else if (readEnvValue(out, varName) !== String(v)) out = setEnvLine(out, varName, String(v))
  }
  return out
}

/**
 * Today's usage from the ledger text, or null when it cannot be read. A
 * ledger from an earlier UTC day means nothing is used today: the throttle
 * starts a fresh day at midnight UTC.
 */
export function parseLedger(text: string, today: string): DailyUsage | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const { day, turns, spend_usd: spend } = data as { day?: unknown; turns?: unknown; spend_usd?: unknown }
  if (typeof day !== 'string' || typeof turns !== 'number' || !Number.isInteger(turns)) return null
  if (typeof spend !== 'number' || !Number.isFinite(spend)) return null
  if (day !== today) return { spendUsd: 0, turns: 0 }
  return { spendUsd: spend, turns }
}

function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/** Today's usage for an agent's data dir, or null when there is no readable ledger. */
export function readUsage(dataDir: string): DailyUsage | null {
  try {
    return parseLedger(fs.readFileSync(path.join(dataDir, 'throttle', 'ledger.json'), 'utf-8'), utcDay())
  } catch {
    return null
  }
}

export type DailyLimitsRead = {
  ok: true
  saved: DailyLimits
  defaults: typeof DAILY_LIMIT_DEFAULTS
  usage: DailyUsage | null
}

export function readHarnessDailyLimits(harnessId: string): DailyLimitsRead | Fail {
  const harness = services.harness.get(harnessId)
  if (!harness) return { ok: false, status: 404, error: 'Harness not found' }
  const dataDir = tuningDataDir(harness)
  let env: string
  try {
    env = fs.readFileSync(path.join(dataDir, '.env'), 'utf-8')
  } catch {
    return { ok: false, status: 404, error: 'Agent .env not found' }
  }
  return { ok: true, saved: readDailyLimits(env), defaults: DAILY_LIMIT_DEFAULTS, usage: readUsage(dataDir) }
}

export function applyDailyLimitsToHarness(
  harnessId: string,
  edits: DailyLimitEdits,
  opts: { who: string; expected?: Partial<DailyLimits> },
): ({ ok: true; unchanged: boolean; saved: DailyLimits }) | Fail {
  const bad = validateDailyLimits(edits)
  if (bad) return bad
  const harness = services.harness.get(harnessId)
  if (!harness) return { ok: false, status: 404, error: 'Harness not found' }
  const envPath = path.join(tuningDataDir(harness), '.env')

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

  fs.writeFileSync(envPath, next, { mode: 0o600 })
  const after = readDailyLimits(next)
  const changes = Object.fromEntries(
    (['spendUsd', 'turns'] as const)
      .filter((k) => before[k] !== after[k])
      .map((k) => [k === 'spendUsd' ? SPEND_VAR : TURNS_VAR, { from: before[k], to: after[k] }]),
  )
  services.audit.append({ who: opts.who, what: 'harness.daily-limits.update', target: harnessId, meta: changes })
  return { ok: true, unchanged: false, saved: after }
}

/**
 * One throttle variable as the running container has it. Asks for that one
 * variable only (`printenv NAME`), never the whole environment. printenv
 * exits 1 with no output when the variable is unset; any error from docker
 * itself (container stopped, missing, timed out) means "unknown".
 */
export async function readRunningLimit(
  docker: Pick<DockerService, 'execInContainer'>,
  container: string,
  varName: typeof SPEND_VAR | typeof TURNS_VAR,
): Promise<{ known: true; value: string | null } | { known: false }> {
  try {
    const out = await docker.execInContainer(container, ['printenv', varName], 5000)
    return { known: true, value: out.trim() }
  } catch (err) {
    const e = err as { code?: unknown; stderr?: unknown }
    if (e.code === 1 && !String(e.stderr ?? '').trim()) return { known: true, value: null }
    return { known: false }
  }
}

/** The values the running container enforces, or null when they cannot be read. */
export async function readRunningLimits(
  docker: Pick<DockerService, 'execInContainer'>,
  container: string | undefined,
): Promise<{ spendUsd: number; turns: number } | null> {
  if (!container) return null
  const [spend, turns] = await Promise.all([
    readRunningLimit(docker, container, SPEND_VAR),
    readRunningLimit(docker, container, TURNS_VAR),
  ])
  if (!spend.known || !turns.known) return null
  return {
    spendUsd: parseSpend(spend.value ?? undefined) ?? DAILY_LIMIT_DEFAULTS.spendUsd,
    turns: parseTurns(turns.value ?? undefined) ?? DAILY_LIMIT_DEFAULTS.turns,
  }
}
