/**
 * Tests for the daily limits: the per-agent spend cap and turn ceiling that
 * Hermes' gateway throttle reads from the agent's .env, and today's usage
 * from its throttle ledger.
 *
 * The properties that matter on a live fleet:
 *  - a save changes only the two throttle lines, never another line,
 *  - a value the throttle would ignore or misread never reaches disk,
 *  - a hand-edited line is reported, not guessed at, and a clear removes it
 *    in every form,
 *  - a ledger the throttle cannot read is reported as blocking, not as
 *    "no data",
 *  - nothing but the two throttle values ever leaves the .env.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'

let tmpDir = ''

vi.mock('@/lib/services', () => ({
  services: {
    harness: { get: vi.fn(), list: vi.fn() },
    audit: { append: vi.fn() },
    docker: { containerTimes: vi.fn(() => ({})) },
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
  LEDGER_MAX_BYTES,
  readDailyLimits,
  spliceDailyLimits,
  validateDailyLimits,
  parseLedger,
  readMultiplex,
  readDailyLimitsFor,
  applyDailyLimitsToHarness,
} from '../daily-limits'
import { services } from '@/lib/services'
import { Storage } from '../storage'
import { DATA_DIR } from '../data-dir'
import { readRestartPending, markRestartPending } from '../restart-pending'

const HARNESS = { id: 'h_test', name: 'test', serviceName: 'hermes-test' }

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

  it('reads a quoted value and ignores a commented-out line', () => {
    expect(readDailyLimits(`# ${SPEND_VAR}=99\n${TURNS_VAR}="120"\n`)).toEqual({ spendUsd: null, turns: 120 })
  })

  it.each([
    ['inf'], ['nan'], ['0x10'], ['1_0'], ['-1'], ['1e3'], ['abc'], ['10.'],
  ])('reports a spend value of %s as unreadable', (v) => {
    expect(readDailyLimits(`${SPEND_VAR}=${v}\n`).spendUsd).toBe('unreadable')
  })

  it('reports a fractional turn ceiling as unreadable', () => {
    expect(readDailyLimits(`${TURNS_VAR}=40.5\n`).turns).toBe('unreadable')
  })

  it.each([
    [`export ${SPEND_VAR}=5`],
    [`  ${SPEND_VAR}=5`],
    [`${SPEND_VAR} = 5`],
    [`${SPEND_VAR}=5\nexport ${SPEND_VAR}=6`],
  ])('reports a hand-written line form as unreadable: %j', (line) => {
    expect(readDailyLimits(line + '\n').spendUsd).toBe('unreadable')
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
    [[]],
    [[5]],
    [null],
    ['5'],
  ])('refuses %j', (edits) => {
    expect(validateDailyLimits(edits)).toMatchObject({ ok: false, status: 400 })
  })

  it('refuses an unknown field', () => {
    expect(validateDailyLimits({ budget: 5 })).toMatchObject({ ok: false, status: 400 })
  })
})

describe('spliceDailyLimits', () => {
  it('updates an existing line in place and keeps every other line', () => {
    const out = spliceDailyLimits(ENV, { spendUsd: 40 })
    expect(out).toBe(ENV.replace(`${SPEND_VAR}=25`, `${SPEND_VAR}=40`))
  })

  it('appends a missing line at the end', () => {
    expect(spliceDailyLimits(ENV, { turns: 500 })).toBe(`${ENV}${TURNS_VAR}=500\n`)
  })

  it('keeps trailing blank lines and the file’s CRLF line ending when appending', () => {
    expect(spliceDailyLimits('A=1\n\n\n', { turns: 5 })).toBe(`A=1\n\n\n${TURNS_VAR}=5\n`)
    expect(spliceDailyLimits('A=1\r\nB=2', { turns: 5 })).toBe(`A=1\r\nB=2\r\n${TURNS_VAR}=5\r\n`)
    expect(spliceDailyLimits('', { turns: 5 })).toBe(`${TURNS_VAR}=5\n`)
  })

  it('removes the line on null, leaving every other line as it was', () => {
    expect(spliceDailyLimits(ENV, { spendUsd: null })).toBe(ENV.replace(`${SPEND_VAR}=25\n`, ''))
  })

  it('removes duplicate lines too, so compose cannot keep a stale one', () => {
    const env = `${SPEND_VAR}=5\nA=1\n${SPEND_VAR}=7\n`
    expect(spliceDailyLimits(env, { spendUsd: null })).toBe('A=1\n')
    expect(spliceDailyLimits(env, { spendUsd: 9 })).toBe(`${SPEND_VAR}=9\nA=1\n`)
  })

  it('clears and replaces export, indented and spaced lines too', () => {
    const env = `A=1\nexport ${SPEND_VAR}=5\n  ${SPEND_VAR} = 6\nB=2\n`
    expect(spliceDailyLimits(env, { spendUsd: null })).toBe('A=1\nB=2\n')
    expect(spliceDailyLimits(env, { spendUsd: 9 })).toBe(`A=1\n${SPEND_VAR}=9\nB=2\n`)
  })

  it('does not touch a different key that shares a prefix', () => {
    const env = `${SPEND_VAR}_OLD=5\n`
    expect(spliceDailyLimits(env, { spendUsd: null })).toBe(env)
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
      .toEqual({ state: 'ok', usage: { turns: 18, spendUsd: 7.125 } })
  })

  it('reads an int spend and a boolean turn count the way Python does', () => {
    expect(parseLedger('{"day": "2030-01-15", "turns": true, "spend_usd": 3}', today))
      .toEqual({ state: 'ok', usage: { turns: 1, spendUsd: 3 } })
  })

  it('reads a stale day as zero used today', () => {
    expect(parseLedger('{"day": "2030-01-14", "turns": 299, "spend_usd": 9.9}', today))
      .toEqual({ state: 'ok', usage: { turns: 0, spendUsd: 0 } })
  })

  it.each([
    ['not json'],
    ['[]'],
    ['null'],
    ['{"day": 1, "turns": 2, "spend_usd": 3}'],
    ['{"day": "2030-01-15", "turns": 1.5, "spend_usd": 3}'],
    ['{"day": "2030-01-15", "turns": 5.0, "spend_usd": 3}'],
    ['{"day": "2030-01-15", "turns": 5e0, "spend_usd": 3}'],
    ['{"day": "2030-01-15", "turns": 1, "spend_usd": "3"}'],
    ['{"day": "2030-01-15", "turns": 1}'],
  ])('reads %s as a ledger error', (text) => {
    expect(parseLedger(text, today)).toEqual({ state: 'error' })
  })

  it('checks the schema before the day, as the throttle does', () => {
    expect(parseLedger('{"day": "2030-01-14", "turns": 5.0, "spend_usd": 3}', today)).toEqual({ state: 'error' })
  })

  it('returns only the ledger fields', () => {
    expect(parseLedger('{"day": "2030-01-15", "turns": 1, "spend_usd": 2, "extra": "x"}', today))
      .toEqual({ state: 'ok', usage: { turns: 1, spendUsd: 2 } })
  })
})

describe('readMultiplex', () => {
  it('is off by default', () => {
    expect(readMultiplex('A=1\n', null)).toBe(false)
    expect(readMultiplex('A=1\n', 'model:\n  default: x\n')).toBe(false)
  })

  it('reads config.yaml at the top level or under gateway:', () => {
    expect(readMultiplex('', 'multiplex_profiles: true\n')).toBe(true)
    expect(readMultiplex('', 'gateway:\n  multiplex_profiles: yes\n')).toBe(true)
    expect(readMultiplex('', 'gateway:\n  multiplex_profiles: false\n')).toBe(false)
  })

  it('reads YAML 1 as on, and honours an export line', () => {
    expect(readMultiplex('', 'multiplex_profiles: 1\n')).toBe(true)
    expect(readMultiplex('export GATEWAY_MULTIPLEX_PROFILES=1\n', null)).toBe(true)
  })

  it('lets a recognised env token win over config.yaml', () => {
    expect(readMultiplex('GATEWAY_MULTIPLEX_PROFILES=on\n', null)).toBe(true)
    expect(readMultiplex('GATEWAY_MULTIPLEX_PROFILES=0\n', 'multiplex_profiles: true\n')).toBe(false)
    expect(readMultiplex('GATEWAY_MULTIPLEX_PROFILES=maybe\n', 'multiplex_profiles: true\n')).toBe(true)
  })
})

describe('readDailyLimitsFor / applyDailyLimitsToHarness', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fs.rmSync(path.join(DATA_DIR, 'daily-limits-restart.json'), { force: true })
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-daily-limits-'))
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const envPath = () => path.join(tmpDir, '.env')
  const ledgerPath = () => path.join(tmpDir, 'throttle', 'ledger.json')
  const todayUtc = () => new Date().toISOString().slice(0, 10)
  const writeLedger = (text: string) => {
    fs.mkdirSync(path.dirname(ledgerPath()), { recursive: true })
    fs.writeFileSync(ledgerPath(), text)
  }

  it('reads saved values, defaults, today’s usage and the gateway mode', () => {
    fs.writeFileSync(envPath(), ENV)
    writeLedger(JSON.stringify({ day: todayUtc(), turns: 3, spend_usd: 1.5 }))
    expect(readDailyLimitsFor(HARNESS)).toEqual({
      ok: true,
      saved: { spendUsd: 25, turns: null },
      defaults: DAILY_LIMIT_DEFAULTS,
      ledger: { state: 'ok', usage: { spendUsd: 1.5, turns: 3 } },
      multiplex: false,
      restartPending: [],
    })
    expect(services.harness.get).not.toHaveBeenCalled()
    expect(services.harness.list).not.toHaveBeenCalled()
  })

  it('never returns another .env value', () => {
    fs.writeFileSync(envPath(), ENV)
    const text = JSON.stringify(readDailyLimitsFor(HARNESS))
    expect(text).not.toContain('placeholder-secret')
    expect(text).not.toContain('token-value')
  })

  it('tells a missing ledger from a malformed, wrong-schema or unreadable one', () => {
    fs.writeFileSync(envPath(), ENV)
    expect(readDailyLimitsFor(HARNESS)).toMatchObject({ ledger: { state: 'missing' } })
    writeLedger('{not json')
    expect(readDailyLimitsFor(HARNESS)).toMatchObject({ ledger: { state: 'error' } })
    writeLedger(JSON.stringify({ day: todayUtc(), turns: '3', spend_usd: 1 }))
    expect(readDailyLimitsFor(HARNESS)).toMatchObject({ ledger: { state: 'error' } })
    writeLedger(`{"day": "${todayUtc()}", "turns": 3.0, "spend_usd": 1}`)
    expect(readDailyLimitsFor(HARNESS)).toMatchObject({ ledger: { state: 'error' } })
    fs.rmSync(ledgerPath())
    fs.mkdirSync(ledgerPath()) // a directory where the file should be
    expect(readDailyLimitsFor(HARNESS)).toMatchObject({ ledger: { state: 'error' } })
  })

  it('does not parse a ledger past the size cap', () => {
    fs.writeFileSync(envPath(), ENV)
    writeLedger(' '.repeat(LEDGER_MAX_BYTES + 1))
    expect(readDailyLimitsFor(HARNESS)).toMatchObject({ ledger: { state: 'unknown' } })
  })

  it('refuses an agent with no .env', () => {
    expect(readDailyLimitsFor(HARNESS)).toMatchObject({ ok: false, status: 404 })
    expect(applyDailyLimitsToHarness(HARNESS, { spendUsd: 5 }, { who: 'api' })).toMatchObject({ ok: false, status: 404 })
    expect(fs.existsSync(envPath())).toBe(false)
  })

  it('writes, audits only the two values, and reads back', () => {
    fs.writeFileSync(envPath(), ENV, { mode: 0o600 })
    const r = applyDailyLimitsToHarness(HARNESS, { spendUsd: 40, turns: 500 }, { who: 'api' })
    expect(r).toEqual({ ok: true, unchanged: false, saved: { spendUsd: 40, turns: 500 } })
    const after = fs.readFileSync(envPath(), 'utf-8')
    expect(after).toContain('MODEL_API_KEY=placeholder-secret')
    expect(after).toContain('# trailing comment')
    expect(readDailyLimits(after)).toEqual({ spendUsd: 40, turns: 500 })
    expect(fs.statSync(envPath()).mode & 0o777).toBe(0o600)
    expect(services.audit.append).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(services.audit.append).mock.calls)).not.toContain('placeholder-secret')
  })

  it('leaves the .env intact when the write fails', () => {
    fs.writeFileSync(envPath(), ENV)
    vi.spyOn(fs, 'writeSync').mockImplementation(() => { throw new Error('no space') })
    expect(applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })).toMatchObject({ ok: false, status: 500 })
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })

  it('refuses to write through a symlinked .env', () => {
    const real = path.join(tmpDir, 'elsewhere.env')
    fs.writeFileSync(real, ENV)
    fs.symlinkSync(real, envPath())
    expect(applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })).toMatchObject({ ok: false, status: 500, error: expect.stringMatching(/symlink/) })
    expect(fs.readFileSync(real, 'utf-8')).toBe(ENV)
  })

  it('clears a value back to the default by removing its line', () => {
    fs.writeFileSync(envPath(), ENV)
    const r = applyDailyLimitsToHarness(HARNESS, { spendUsd: null }, { who: 'api' })
    expect(r).toMatchObject({ ok: true, saved: { spendUsd: null, turns: null } })
    expect(fs.readFileSync(envPath(), 'utf-8')).not.toContain(SPEND_VAR)
  })

  it('a no-op save does not touch the file or the audit log', () => {
    fs.writeFileSync(envPath(), ENV)
    const mtime = fs.statSync(envPath()).mtimeMs
    const r = applyDailyLimitsToHarness(HARNESS, { spendUsd: 25 }, { who: 'api' })
    expect(r).toMatchObject({ ok: true, unchanged: true })
    expect(fs.statSync(envPath()).mtimeMs).toBe(mtime)
    expect(services.audit.append).not.toHaveBeenCalled()
  })

  it('refuses with 409 when the file changed since the editor loaded it', () => {
    fs.writeFileSync(envPath(), ENV)
    const r = applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api', expected: { spendUsd: 10 } })
    expect(r).toMatchObject({ ok: false, status: 409 })
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })

  it('refuses an invalid value before reading anything', () => {
    fs.writeFileSync(envPath(), ENV)
    expect(applyDailyLimitsToHarness(HARNESS, { spendUsd: 5000 }, { who: 'api' })).toMatchObject({ ok: false, status: 400 })
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })

  describe('restart pending', () => {
    const pending = () => readRestartPending(new Storage(DATA_DIR), HARNESS.id, null)

    it('marks nothing when a set value applies on the next turn', () => {
      fs.writeFileSync(envPath(), ENV)
      applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })
      expect(pending()).toEqual([])
    })

    it('marks an agent paused at its limit when the save lands', () => {
      fs.writeFileSync(envPath(), ENV) // cap 25
      writeLedger(JSON.stringify({ day: todayUtc(), turns: 3, spend_usd: 26 }))
      applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })
      expect(pending()).toEqual(['paused'])
      // It outlives the save: a later read reports it.
      expect(readDailyLimitsFor(HARNESS)).toMatchObject({ restartPending: ['paused'] })
    })

    it('marks a cleared value', () => {
      fs.writeFileSync(envPath(), ENV)
      applyDailyLimitsToHarness(HARNESS, { spendUsd: null }, { who: 'api' })
      expect(pending()).toEqual(['cleared'])
    })

    it('marks a multiplexing agent', () => {
      fs.writeFileSync(envPath(), ENV + 'GATEWAY_MULTIPLEX_PROFILES=true\n')
      applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })
      expect(pending()).toEqual(['multiplex'])
    })

    it('marks nothing for a ledger error, which a restart does not fix', () => {
      fs.writeFileSync(envPath(), ENV)
      writeLedger('{not json')
      applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })
      expect(pending()).toEqual([])
    })

    it('marks nothing for a no-op save', () => {
      fs.writeFileSync(envPath(), ENV)
      writeLedger(JSON.stringify({ day: todayUtc(), turns: 3, spend_usd: 26 }))
      applyDailyLimitsToHarness(HARNESS, { spendUsd: 25 }, { who: 'api' })
      expect(pending()).toEqual([])
    })

    it('marks an agent paused at its turn ceiling', () => {
      fs.writeFileSync(envPath(), ENV + TURNS_VAR + '=18\n')
      writeLedger(JSON.stringify({ day: todayUtc(), turns: 18, spend_usd: 7.125 }))
      applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })
      expect(pending()).toEqual(['paused'])
    })

    it('does not mark paused from saved-before limits while an earlier marker is still pending', () => {
      fs.writeFileSync(envPath(), ENV)
      markRestartPending(new Storage(DATA_DIR), HARNESS.id, ['multiplex'])
      writeLedger(JSON.stringify({ day: todayUtc(), turns: 3, spend_usd: 26 }))
      applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })
      expect(pending()).toEqual(['multiplex'])
    })

    it('does not mark paused when a saved limit is unreadable', () => {
      // Hermes reads 40.5 as its default, which this page cannot know for sure.
      fs.writeFileSync(envPath(), ENV + TURNS_VAR + '=40.5\n')
      writeLedger(JSON.stringify({ day: todayUtc(), turns: 3, spend_usd: 26 }))
      applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })
      expect(pending()).toEqual([])
    })

    it('resolves from the container times docker reports', () => {
      fs.writeFileSync(envPath(), ENV)
      markRestartPending(new Storage(DATA_DIR), HARNESS.id, ['cleared'])
      const later = new Date(Date.now() + 60_000).toISOString()
      vi.mocked(services.docker.containerTimes).mockReturnValueOnce({ [HARNESS.serviceName]: { startedAt: later, createdAt: '2000-01-01T00:00:00Z' } })
      expect(readDailyLimitsFor(HARNESS)).toMatchObject({ restartPending: ['cleared'] })
      vi.mocked(services.docker.containerTimes).mockReturnValueOnce({ [HARNESS.serviceName]: { startedAt: later, createdAt: later } })
      expect(readDailyLimitsFor(HARNESS)).toMatchObject({ restartPending: [] })
    })

    it('asks docker nothing when no marker is stored', () => {
      fs.writeFileSync(envPath(), ENV)
      vi.mocked(services.docker.containerTimes).mockClear()
      readDailyLimitsFor(HARNESS)
      expect(services.docker.containerTimes).not.toHaveBeenCalled()
    })

    it('reads a marker set elsewhere', () => {
      fs.writeFileSync(envPath(), ENV)
      markRestartPending(new Storage(DATA_DIR), HARNESS.id, ['cleared'])
      expect(readDailyLimitsFor(HARNESS)).toMatchObject({ restartPending: ['cleared'] })
    })
  })

  it('returns a clear 500 when the .env cannot be written, with no file contents', () => {
    fs.writeFileSync(envPath(), ENV)
    vi.spyOn(fs, 'writeSync').mockImplementation(() => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }) })
    const r = applyDailyLimitsToHarness(HARNESS, { spendUsd: 40 }, { who: 'api' })
    expect(r).toMatchObject({ ok: false, status: 500 })
    expect(JSON.stringify(r)).not.toContain('placeholder-secret')
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })
})
