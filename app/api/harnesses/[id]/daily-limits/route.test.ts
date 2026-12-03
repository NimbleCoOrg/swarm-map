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
const exec = vi.fn()

vi.mock('@/lib/services', () => ({
  services: {
    harness: { get: vi.fn((id: string) => AGENTS[id]), restart: vi.fn() },
    audit: { append: vi.fn() },
    docker: { execInContainer: (...a: unknown[]) => exec(...a) },
  },
}))
vi.mock('@/lib/services/harness', async () => {
  const actual = await vi.importActual<typeof import('@/lib/services/harness')>('@/lib/services/harness')
  return { ...actual, guessDataDir: vi.fn(() => tmpDir) }
})

import { GET, PUT } from './route'
import { services } from '@/lib/services'
import { SPEND_VAR, TURNS_VAR } from '@/lib/services/daily-limits'

const params = (id: string) => ({ params: Promise.resolve({ id }) })
const put = (body: unknown) =>
  new Request('http://x/api/harnesses/h_test/daily-limits', { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
const ENV = `SECRET_KEY=placeholder-secret\n${SPEND_VAR}=40\n`
const envPath = () => path.join(tmpDir, '.env')

beforeEach(() => {
  vi.clearAllMocks()
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-daily-limits-route-'))
  fs.writeFileSync(envPath(), ENV)
  exec.mockImplementation(async (_c: string, argv: string[]) => {
    if (argv[1] === SPEND_VAR) return '10\n'
    throw Object.assign(new Error('exit 1'), { code: 1, stderr: '' })
  })
})
afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

describe('GET /api/harnesses/:id/daily-limits', () => {
  it('returns saved, default, running and usage, and no other .env value', async () => {
    const res = await GET(new Request('http://x'), params('h_test'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      supported: true,
      saved: { spendUsd: 40, turns: null },
      defaults: { spendUsd: 10, turns: 300 },
      running: { spendUsd: 10, turns: 300 },
      usage: null,
    })
    expect(JSON.stringify(body)).not.toContain('placeholder-secret')
    // Only the two throttle variables are asked for, one each.
    expect(exec.mock.calls.map((c) => c[1])).toEqual([['printenv', SPEND_VAR], ['printenv', TURNS_VAR]])
  })

  it('reports running as unknown when docker cannot answer', async () => {
    exec.mockRejectedValue(Object.assign(new Error('x'), { code: 1, stderr: 'No such container' }))
    const body = await (await GET(new Request('http://x'), params('h_test'))).json()
    expect(body.running).toBeNull()
  })

  it('says unsupported for a runtime other than Hermes, and reads nothing', async () => {
    const res = await GET(new Request('http://x'), params('h_proxy'))
    expect(await res.json()).toEqual({ supported: false })
    expect(exec).not.toHaveBeenCalled()
  })

  it('404s on an unknown agent', async () => {
    expect((await GET(new Request('http://x'), params('h_nope'))).status).toBe(404)
  })

  it('400s on a malformed id', async () => {
    expect((await GET(new Request('http://x'), params('../etc'))).status).toBe(400)
  })
})

describe('PUT /api/harnesses/:id/daily-limits', () => {
  it('writes the values and does not restart the agent', async () => {
    const res = await PUT(put({ values: { spendUsd: 25.5, turns: 120 } }), params('h_test'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, unchanged: false, saved: { spendUsd: 25.5, turns: 120 } })
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(`SECRET_KEY=placeholder-secret\n${SPEND_VAR}=25.5\n${TURNS_VAR}=120\n`)
    expect(services.harness.restart).not.toHaveBeenCalled()
  })

  it('clears a value with null', async () => {
    const res = await PUT(put({ values: { spendUsd: null } }), params('h_test'))
    expect(res.status).toBe(200)
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe('SECRET_KEY=placeholder-secret\n')
  })

  it('400s on an out-of-range value and writes nothing', async () => {
    const res = await PUT(put({ values: { spendUsd: 1500 } }), params('h_test'))
    expect(res.status).toBe(400)
    expect(fs.readFileSync(envPath(), 'utf-8')).toBe(ENV)
  })

  it('400s on a body without values', async () => {
    expect((await PUT(put({}), params('h_test'))).status).toBe(400)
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
