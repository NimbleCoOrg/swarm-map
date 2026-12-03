/**
 * Tests for the daily limits: the per-agent spend cap and turn ceiling that
 * Hermes' gateway throttle reads from the agent's .env, and today's usage
 * from its throttle ledger.
 *
 * The properties that matter on a live fleet:
 *  - a save changes only the two throttle lines, never another line,
 *  - a value the throttle would ignore or misread never reaches disk,
 *  - a ledger that is missing, stale or malformed reads safely,
 *  - nothing but the two throttle values ever leaves the .env.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'

let tmpDir = ''
const mockGet = vi.fn((id: string) =>
  id === 'h_test' ? { id: 'h_test', name: 'test', runtime: 'hermes', serviceName: 'hermes-test' } : undefined
)

vi.mock('@/lib/services', () => ({
  services: {
    harness: { get: (id: string) => mockGet(id) },
    audit: { append: vi.fn() },
  },
}))

vi.mock('@/lib/services/harness', async () => {
  const actual = await vi.importActual<typeof import('@/lib/services/harness')>('@/lib/services/harness')
  return { ...actual, guessDataDir: vi.fn(() => tmpDir) }
})

import {
  SPEND_VAR,
  TURNS_VAR,
  DAILY_LIMIT_DEFAULTS,
  readDailyLimits,
  spliceDailyLimits,
  validateDailyLimits,
  parseLedger,
  readHarnessDailyLimits,
  applyDailyLimitsToHarness,
  readRunningLimit,
} from '../daily-limits'
import { services } from '@/lib/services'

const ENV = [
  '# agent env',
  'MODEL_API_KEY=placeholder-secret',
  'DISCORD_BOT_TOKEN="token-value"',
  '',
  `${SPEND_VAR}=25`,
  '# trailing comment',
  'VPN_ENABLED=false',
  '',
].join('\n')

describe('readDailyLimits', () => {
  it('reads both values when set', () => {
    expect(readDailyLimits(ENV + `${TURNS_VAR}=150\n`)).toEqual({ spendUsd: 25, turns: 150 })
  })

  it('reads null for an absent or empty line', () => {
    expect(readDailyLimits('A=1\n')).toEqual({ spendUsd: null, turns: null })
    expect(readDailyLimits(`${SPEND_VAR}=\n${TURNS_VAR}=  \n`)).toEqual({ spendUsd: null, turns: null })
  })

  it('reads null where the throttle would fall back to its default', () => {
    // int("40.5") and a negative both fall back in the runtime.
    expect(readDailyLimits(`${SPEND_VAR}=abc\n${TURNS_VAR}=40.5\n`)).toEqual({ spendUsd: null, turns: null })
    expect(readDailyLimits(`${SPEND_VAR}=-1\n${TURNS_VAR}=-3\n`)).toEqual({ spendUsd: null, turns: null })
  })

  it('reads a quoted value and ignores a commented-out line', () => {
    expect(readDailyLimits(`# ${SPEND_VAR}=99\n${TURNS_VAR}="120"\n`)).toEqual({ spendUsd: null, turns: 120 })
  })
})

describe('validateDailyLimits', () => {
  it('accepts sane values and null', () => {
    expect(validateDailyLimits({ spendUsd: 40 })).toBeNull()
    expect(validateDailyLimits({ spendUsd: 12.5, turns: 300 })).toBeNull()
    expect(validateDailyLimits({ spendUsd: 0.01, turns: 1 })).toBeNull()
    expect(validateDailyLimits({ spendUsd: 1000, turns: 10000 })).toBeNull()
    expect(validateDailyLimits({ spendUsd: null, turns: null })).toBeNull()
    expect(validateDailyLimits({})).toBeNull()
  })

  it.each([
    [{ spendUsd: 0 }],
    [{ spendUsd: -5 }],
    [{ spendUsd: 1000.01 }],
    [{ spendUsd: 1.234 }],
    [{ spendUsd: Number.NaN }],
    [{ spendUsd: Number.POSITIVE_INFINITY }],
    [{ spendUsd: '40' }],
    [{ turns: 0 }],
    [{ turns: 1.5 }],
    [{ turns: 10001 }],
    [{ turns: '300' }],
  ])('refuses %j', (edits) => {
    expect(validateDailyLimits(edits as never)).toMatchObject({ ok: false, status: 400 })
  })

  it('refuses an unknown field', () => {
    expect(validateDailyLimits({ budget: 5 } as never)).toMatchObject({ ok: false, status: 400 })
  })
})

describe('spliceDailyLimits', () => {
  it('updates an existing line in place and keeps every other line', () => {
    const out = spliceDailyLimits(ENV, { spendUsd: 40 })
    expect(out).toBe(ENV.replace(`${SPEND_VAR}=25`, `${SPEND_VAR}=40`))
  })

  it('appends a missing line at the end', () => {
    const out = spliceDailyLimits(ENV, { turns: 500 })
    expect(out.startsWith(ENV.trimEnd())).toBe(true)
    expect(out.endsWith(`\n${TURNS_VAR}=500\n`)).toBe(true)
  })

  it('removes the line on null, leaving every other line as it was', () => {
    const out = spliceDailyLimits(ENV, { spendUsd: null })
    expect(out).toBe(ENV.replace(`${SPEND_VAR}=25\n`, ''))
  })

  it('removes duplicate lines too, so compose cannot keep a stale one', () => {
    const env = `${SPEND_VAR}=5\nA=1\n${SPEND_VAR}=7\n`
    expect(spliceDailyLimits(env, { spendUsd: null })).toBe('A=1\n')
    expect(spliceDailyLimits(env, { spendUsd: 9 })).toBe(`${SPEND_VAR}=9\nA=1\n`)
  })

  it('is byte-identical when nothing changes', () => {
    expect(spliceDailyLimits(ENV, {})).toBe(ENV)
    expect(spliceDailyLimits(ENV, { turns: null })).toBe(ENV)
    expect(spliceDailyLimits(ENV, { spendUsd: 25 })).toBe(ENV)
  })

  it('writes cents without float noise', () => {
    expect(spliceDailyLimits('', { spendUsd: 12.5 })).toBe(`${SPEND_VAR}=12.5\n`)
  })
})

describe('parseLedger', () => {
  const today = '2030-01-15'

  it('reads today’s usage', () => {
    expect(parseLedger('{"day": "2030-01-15", "turns": 18, "spend_usd": 7.125}', today))
      .toEqual({ turns: 18, spendUsd: 7.125 })
  })

  it('reads a stale day as zero used today', () => {
    expect(parseLedger('{"day": "2030-01-14", "turns": 299, "spend_usd": 9.9}', today))
      .toEqual({ turns: 0, spendUsd: 0 })
  })

  it.each([
    ['not json'],
    ['[]'],
    ['null'],
    ['{"day": 1, "turns": 2, "spend_usd": 3}'],
    ['{"day": "2030-01-15", "turns": 1.5, "spend_usd": 3}'],
    ['{"day": "2030-01-15", "turns": 1, "spend_usd": "3"}'],
    ['{"day": "2030-01-15", "turns": 1}'],
  ])('reads %s as no data', (text) => {
    expect(parseLedger(text, today)).toBeNull()
  })

  it('returns only the three ledger fields', () => {
    const r = parseLedger('{"day": "2030-01-15", "turns": 1, "spend_usd": 2, "extra": "x"}', today)
    expect(r).toEqual({ turns: 1, spendUsd: 2 })
  })
})

describe('readRunningLimit', () => {
  const docker = (impl: () => Promise<string>) => ({ execInContainer: vi.fn(impl) })

  it('asks the container for exactly one variable', async () => {
    const d = docker(async () => '40\n')
    expect(await readRunningLimit(d, 'hermes-test', SPEND_VAR)).toEqual({ known: true, value: '40' })
    expect(d.execInContainer).toHaveBeenCalledWith('hermes-test', ['printenv', SPEND_VAR], expect.any(Number))
  })

  it('reads an unset variable (printenv exit 1, no stderr) as unset', async () => {
    const d = docker(async () => { throw Object.assign(new Error('exit 1'), { code: 1, stderr: '' }) })
    expect(await readRunningLimit(d, 'hermes-test', SPEND_VAR)).toEqual({ known: true, value: null })
  })

  it('reads any docker error as unknown', async () => {
    const d = docker(async () => { throw Object.assign(new Error('x'), { code: 1, stderr: 'Error response from daemon: container is not running' }) })
    expect(await readRunningLimit(d, 'hermes-test', SPEND_VAR)).toEqual({ known: false })
  })
})

describe('readHarnessDailyLimits / applyDailyLimitsToHarness', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-daily-limits-'))
  })
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const envPath = () => path.join(tmpDir, '.env')
  const ledgerPath = () => path.join(tmpDir, 'throttle', 'ledger.json')
  const todayUtc = () => new Date().toISOString().slice(0, 10)

  it('reads saved values, defaults and today’s usage', () => {
    fs.writeFileSync(envPath(), ENV)
    fs.mkdirSync(path.dirname(ledgerPath()))
    fs.writeFileSync(ledgerPath(), JSON.stringify({ day: todayUtc(), turns: 3, spend_usd: 1.5 }))
    const r = readHarnessDailyLimits('h_test')
    expect(r).toEqual({
      ok: true,
      saved: { spendUsd: 25, turns: null },
      defaults: DAILY_LIMIT_DEFAULTS,
      usage: { spendUsd: 1.5, turns: 3 },
    })
  })

  it('never returns another .env value', () => {
    fs.writeFileSync(envPath(), ENV)
    const text = JSON.stringify(readHarnessDailyLimits('h_test'))
    expect(text).not.toContain('placeholder-secret')
    expect(text).not.toContain('token-value')
  })

  it('reads a missing ledger as no usage data, not an error', () => {
    fs.writeFileSync(envPath(), ENV)
    expect(readHarnessDailyLimits('h_test')).toMatchObject({ ok: true, usage: null })
  })

  it('reads an unreadable ledger as no usage data, not an error', () => {
    fs.writeFileSync(envPath(), ENV)
    fs.mkdirSync(ledgerPath(), { recursive: true }) // a directory where the file should be
    expect(readHarnessDailyLimits('h_test')).toMatchObject({ ok: true, usage: null })
  })

  it('refuses an agent with no .env', () => {
    expect(readHarnessDailyLimits('h_test')).toMatchObject({ ok: false, status: 404 })
    expect(applyDailyLimitsToHarness('h_test', { spendUsd: 5 }, { who: 'api' })).toMatchObject({ ok: false, status: 404 })
    expect(fs.existsSync(envPath())).toBe(false)
  })

  it('refuses an unknown agent', () => {
    expect(readHarnessDailyLimits('h_nope')).toMatchObject({ ok: false, status: 404 })
  })

  it('writes, audits only the two values, and reads back', () => {
    fs.writeFileSync(envPath(), ENV)
    const r = applyDailyLimitsToHarness('h_test', { spendUsd: 40, turns: 500 }, { who: 'api' })
    expect(r).toEqual({ ok: true, unchanged: false, saved: { spendUsd: 40, turns: 500 } })
    const after = fs.readFileSync(envPath(), 'utf-8')
    expect(after).toContain('MODEL_API_KEY=placeholder-secret')
    expect(after).toContain('# trailing comment')
    expect(readDailyLimits(after)).toEqual({ spendUsd: 40, turns: 500 })
    expect(services.audit.append).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(services.audit.append).mock.calls)).not.toContain('placeholder-secret')
  })

  it('clears a value back to the default by removing its line', () => {
    fs.writeFileSync(envPath(), ENV)
    const r = applyDailyLimitsToHarness('h_test', { spendUsd: null }, { who: 'api' })
    expect(r).toMatchObject({ ok: true, saved: { spendUsd: null, turns: null } })
    expect(fs.readFileSync(envPath(), 'utf-8')).not.toContain(SPEND_VAR)
  })

  it('a no-op save does not touch the file or the audit log', () => {
    fs.writeFileSync(envPath(), ENV)
    const mtime = fs.statSync(envPath()).mtimeMs
    const r = applyDailyLimitsToHarness('h_test', { spendUsd: 25 }, { who: 'api' })
    expect(r).toMatchObject({ ok: true, unchanged: true })
    expect(fs.statSync(envPath()).mtimeMs).toBe(mtime)
    expect(services.audit.append).not.toHaveBeenCalled()
  })

  it('refuses with 409 when the file changed since the editor loaded it', () => {
    fs.writeFileSync(envPath(), ENV)
    const r = applyDailyLimitsToHarness('h_test', { spendUsd: 40 }, { who: 'api', expected: { spendUsd: 10 } })
    expect(r).toMatchObject({ ok: false, status: 409 })
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })

  it('refuses an invalid value before reading anything', () => {
    fs.writeFileSync(envPath(), ENV)
    expect(applyDailyLimitsToHarness('h_test', { spendUsd: 5000 }, { who: 'api' })).toMatchObject({ ok: false, status: 400 })
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })
})
