// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

let root = ''
const AGENTS = [
  { id: 'h_a', name: 'a', runtime: 'hermes', serviceName: 'hermes-a' },
  { id: 'h_b', name: 'b', runtime: 'hermes', serviceName: 'hermes-b' },
  { id: 'h_c', name: 'c', runtime: 'hermes', serviceName: 'hermes-c' },
  { id: 'h_p', name: 'p', runtime: 'claude-code-proxy' },
]
// Stands in for HarnessService discovery: in production list() runs a full
// Docker discovery and get() is list().find(), so every call is counted.
const discovery = vi.hoisted(() => ({ runs: 0 }))

vi.mock('@/lib/services', () => ({
  services: {
    harness: {
      list: () => { discovery.runs++; return AGENTS },
      get: (id: string) => { discovery.runs++; return AGENTS.find((a) => a.id === id) },
    },
    docker: { execInContainer: vi.fn(), containerTimes: vi.fn(() => ({})) },
  },
}))
vi.mock('@/lib/services/harness', async () => {
  const actual = await vi.importActual<typeof import('@/lib/services/harness')>('@/lib/services/harness')
  return { ...actual, guessDataDir: vi.fn((service: string) => path.join(root, service)) }
})

import { GET } from './route'
import { services } from '@/lib/services'
import { SPEND_VAR, TURNS_VAR } from '@/lib/services/daily-limits'
import { DATA_DIR } from '@/lib/services/data-dir'
import { Storage } from '@/lib/services/storage'
import { markRestartPending } from '@/lib/services/restart-pending'

const today = () => new Date().toISOString().slice(0, 10)
function agentDir(service: string, env: string, ledger?: string) {
  const dir = path.join(root, service)
  fs.mkdirSync(path.join(dir, 'throttle'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.env'), env)
  if (ledger !== undefined) fs.writeFileSync(path.join(dir, 'throttle', 'ledger.json'), ledger)
}

beforeEach(() => {
  discovery.runs = 0
  fs.rmSync(path.join(DATA_DIR, 'daily-limits-restart.json'), { force: true })
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-fleet-limits-'))
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('GET /api/fleet/daily-limits', () => {
  it('runs one discovery per request, however many agents there are', async () => {
    agentDir('hermes-a', 'X=1\n')
    agentDir('hermes-b', 'X=1\n')
    agentDir('hermes-c', 'X=1\n')
    await GET()
    expect(discovery.runs).toBe(1)
  })

  it('lists each Hermes agent against its cap and flags the ones that hit it', async () => {
    agentDir('hermes-a', `${SPEND_VAR}=5\n`, JSON.stringify({ day: today(), turns: 3, spend_usd: 5.01 }))
    agentDir('hermes-b', 'X=1\n', JSON.stringify({ day: '2000-01-01', turns: 999, spend_usd: 999 }))
    agentDir('hermes-c', 'X=1\n')
    const body = await (await GET()).json()
    expect(body.agents).toEqual([
      { id: 'h_a', capUsd: 5, turnCeiling: 300, usage: { spendUsd: 5.01, turns: 3 }, capHit: true, ledgerError: false, restartPending: [] },
      { id: 'h_b', capUsd: 10, turnCeiling: 300, usage: { spendUsd: 0, turns: 0 }, capHit: false, ledgerError: false, restartPending: [] },
      { id: 'h_c', capUsd: 10, turnCeiling: 300, usage: null, capHit: false, ledgerError: false, restartPending: [] },
    ])
    expect(services.docker.execInContainer).not.toHaveBeenCalled()
  })

  it('flags an agent that hit its turn ceiling', async () => {
    agentDir('hermes-a', `${TURNS_VAR}=3\n`, JSON.stringify({ day: today(), turns: 3, spend_usd: 0.2 }))
    const body = await (await GET()).json()
    expect(body.agents[0]).toMatchObject({ id: 'h_a', turnCeiling: 3, capHit: true })
  })

  it('flags an agent whose ledger the throttle cannot read', async () => {
    agentDir('hermes-a', 'X=1\n', `{"day": "${today()}", "turns": 3.0, "spend_usd": 0.2}`)
    const body = await (await GET()).json()
    expect(body.agents[0]).toMatchObject({ id: 'h_a', usage: null, ledgerError: true, capHit: false })
  })

  it('reports an unreadable saved cap as null rather than guessing', async () => {
    agentDir('hermes-a', `${SPEND_VAR}=inf\n`)
    const body = await (await GET()).json()
    expect(body.agents[0]).toMatchObject({ id: 'h_a', capUsd: null })
  })

  it('reports an agent whose saved change still waits on a restart', async () => {
    agentDir('hermes-a', `${SPEND_VAR}=40\n`, JSON.stringify({ day: today(), turns: 3, spend_usd: 12 }))
    markRestartPending(new Storage(DATA_DIR), 'h_a', ['paused'])
    const body = await (await GET()).json()
    expect(body.agents[0]).toMatchObject({ id: 'h_a', capHit: false, restartPending: ['paused'] })
  })

  it('resolves markers from one docker call for all marked agents, and none without markers', async () => {
    agentDir('hermes-a', 'X=1\n')
    agentDir('hermes-b', 'X=1\n')
    agentDir('hermes-c', 'X=1\n')
    const times = vi.mocked(services.docker.containerTimes)
    times.mockClear()
    await GET()
    expect(times).not.toHaveBeenCalled()

    markRestartPending(new Storage(DATA_DIR), 'h_a', ['paused'])
    markRestartPending(new Storage(DATA_DIR), 'h_b', ['cleared'])
    const later = new Date(Date.now() + 60_000).toISOString()
    times.mockReturnValueOnce({ 'hermes-a': { startedAt: later, createdAt: later } })
    const body = await (await GET()).json()
    expect(times).toHaveBeenCalledTimes(1)
    expect(times).toHaveBeenCalledWith(['hermes-a', 'hermes-b'])
    expect(body.agents.map((a: { restartPending: string[] }) => a.restartPending)).toEqual([[], ['cleared'], []])
    expect(discovery.runs).toBe(2)
  })
})
