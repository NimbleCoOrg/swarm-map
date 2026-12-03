// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

let tmpDir = ''
const AGENTS: Record<string, { id: string; name: string; runtime: string; serviceName?: string }> = {
  h_test: { id: 'h_test', name: 'test', runtime: 'hermes', serviceName: 'hermes-test' },
  h_proxy: { id: 'h_proxy', name: 'proxy', runtime: 'claude-code-proxy' },
}

vi.mock('@/lib/services', () => ({
  services: {
    harness: { get: vi.fn((id: string) => AGENTS[id]), list: vi.fn(() => Object.values(AGENTS)), restart: vi.fn() },
    audit: { append: vi.fn() },
    docker: { execInContainer: vi.fn(), containerTimes: vi.fn(() => ({})) },
  },
}))
vi.mock('@/lib/services/harness', async () => {
  const actual = await vi.importActual<typeof import('@/lib/services/harness')>('@/lib/services/harness')
  return { ...actual, guessDataDir: vi.fn(() => tmpDir) }
})

import { GET, PUT } from './route'
import { services } from '@/lib/services'
import { SPEND_VAR, TURNS_VAR } from '@/lib/services/daily-limits'
import { DATA_DIR } from '@/lib/services/data-dir'

const params = (id: string) => ({ params: Promise.resolve({ id }) })
const put = (body: unknown) =>
  new Request('http://x/api/harnesses/h_test/daily-limits', { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
const ENV = `SECRET_KEY=placeholder-secret\n${SPEND_VAR}=40\n`
const envPath = () => path.join(tmpDir, '.env')
// Each harness lookup is a full fleet discovery in production.
const lookups = () => vi.mocked(services.harness.get).mock.calls.length + vi.mocked(services.harness.list).mock.calls.length

beforeEach(() => {
  vi.clearAllMocks()
  fs.rmSync(path.join(DATA_DIR, 'daily-limits-restart.json'), { force: true })
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-daily-limits-route-'))
  fs.writeFileSync(envPath(), ENV)
})
afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

describe('GET /api/harnesses/:id/daily-limits', () => {
  it('returns saved, default, ledger state and gateway mode, and no other .env value', async () => {
    const res = await GET(new Request('http://x'), params('h_test'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      supported: true,
      saved: { spendUsd: 40, turns: null },
      defaults: { spendUsd: 10, turns: 300 },
      ledger: { state: 'missing' },
      multiplex: false,
      restartPending: [],
    })
    expect(JSON.stringify(body)).not.toContain('placeholder-secret')
  })

  it('looks the agent up once and never asks a container', async () => {
    await GET(new Request('http://x'), params('h_test'))
    expect(lookups()).toBe(1)
    expect(services.docker.execInContainer).not.toHaveBeenCalled()
  })

  it('reports a malformed ledger as an error, not as no data', async () => {
    fs.mkdirSync(path.join(tmpDir, 'throttle'))
    fs.writeFileSync(path.join(tmpDir, 'throttle', 'ledger.json'), '{"day": "x", "turns": 1.0, "spend_usd": 0}')
    const body = await (await GET(new Request('http://x'), params('h_test'))).json()
    expect(body.ledger).toEqual({ state: 'error' })
  })

  it('says unsupported for a runtime other than Hermes', async () => {
    const res = await GET(new Request('http://x'), params('h_proxy'))
    expect(await res.json()).toEqual({ supported: false })
  })

  it('404s on an unknown agent', async () => {
    expect((await GET(new Request('http://x'), params('h_nope'))).status).toBe(404)
  })

  it('400s on a malformed id', async () => {
    expect((await GET(new Request('http://x'), params('../etc'))).status).toBe(400)
  })
})

describe('PUT /api/harnesses/:id/daily-limits', () => {
  it('writes the values, looks the agent up once, and does not restart it', async () => {
    const res = await PUT(put({ values: { spendUsd: 25.5, turns: 120 } }), params('h_test'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, unchanged: false, saved: { spendUsd: 25.5, turns: 120 } })
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(`SECRET_KEY=placeholder-secret\n${SPEND_VAR}=25.5\n${TURNS_VAR}=120\n`)
    expect(services.harness.restart).not.toHaveBeenCalled()
    expect(lookups()).toBe(1)
  })

  it('clears a value with null, and a later GET still reports the restart it needs', async () => {
    const res = await PUT(put({ values: { spendUsd: null } }), params('h_test'))
    expect(res.status).toBe(200)
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe('SECRET_KEY=placeholder-secret\n')
    const body = await (await GET(new Request('http://x'), params('h_test'))).json()
    expect(body.restartPending).toEqual(['cleared'])
  })

  it('answers a clear 500 when the .env cannot be written', async () => {
    fs.rmSync(envPath())
    fs.symlinkSync(path.join(tmpDir, 'elsewhere'), envPath())
    fs.writeFileSync(path.join(tmpDir, 'elsewhere'), ENV)
    const res = await PUT(put({ values: { spendUsd: 30 } }), params('h_test'))
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toMatch(/Could not write the agent's \.env/)
    expect(JSON.stringify(body)).not.toContain('placeholder-secret')
  })

  it('400s on an out-of-range value and writes nothing', async () => {
    const res = await PUT(put({ values: { spendUsd: 1500 } }), params('h_test'))
    expect(res.status).toBe(400)
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })

  it('400s on a body without values, or with an array', async () => {
    expect((await PUT(put({}), params('h_test'))).status).toBe(400)
    expect((await PUT(put({ values: [5] }), params('h_test'))).status).toBe(400)
  })

  it('409s when the saved value moved since the editor loaded it', async () => {
    const res = await PUT(put({ values: { spendUsd: 30 }, expected: { spendUsd: 15 } }), params('h_test'))
    expect(res.status).toBe(409)
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })

  it('refuses a runtime other than Hermes', async () => {
    const res = await PUT(put({ values: { spendUsd: 30 } }), params('h_proxy'))
    expect(res.status).toBe(409)
  })
})
