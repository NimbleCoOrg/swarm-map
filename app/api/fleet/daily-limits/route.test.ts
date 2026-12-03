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

vi.mock('@/lib/services', () => ({
  services: {
    harness: { list: () => AGENTS, get: (id: string) => AGENTS.find((a) => a.id === id) },
    docker: { execInContainer: vi.fn() },
  },
}))
vi.mock('@/lib/services/harness', async () => {
  const actual = await vi.importActual<typeof import('@/lib/services/harness')>('@/lib/services/harness')
  return { ...actual, guessDataDir: vi.fn((service: string) => path.join(root, service)) }
})

import { GET } from './route'
import { services } from '@/lib/services'
import { SPEND_VAR } from '@/lib/services/daily-limits'

const today = () => new Date().toISOString().slice(0, 10)
function agentDir(service: string, env: string, ledger?: unknown) {
  const dir = path.join(root, service)
  fs.mkdirSync(path.join(dir, 'throttle'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.env'), env)
  if (ledger !== undefined) fs.writeFileSync(path.join(dir, 'throttle', 'ledger.json'), JSON.stringify(ledger))
}

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-fleet-limits-')) })
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('GET /api/fleet/daily-limits', () => {
  it('lists each Hermes agent against its cap and flags the ones that hit it', async () => {
    agentDir('hermes-a', `${SPEND_VAR}=5\n`, { day: today(), turns: 3, spend_usd: 5.01 })
    agentDir('hermes-b', 'X=1\n', { day: '2000-01-01', turns: 999, spend_usd: 999 })
    agentDir('hermes-c', 'X=1\n')
    const body = await (await GET()).json()
    expect(body.agents).toEqual([
      { id: 'h_a', capUsd: 5, turnCeiling: 300, usage: { spendUsd: 5.01, turns: 3 }, capHit: true },
      { id: 'h_b', capUsd: 10, turnCeiling: 300, usage: { spendUsd: 0, turns: 0 }, capHit: false },
      { id: 'h_c', capUsd: 10, turnCeiling: 300, usage: null, capHit: false },
    ])
    expect(services.docker.execInContainer).not.toHaveBeenCalled()
  })

  it('flags an agent that hit its turn ceiling', async () => {
    agentDir('hermes-a', 'GATEWAY_THROTTLE_DAILY_TURN_CEILING=3\n', { day: today(), turns: 3, spend_usd: 0.2 })
    const body = await (await GET()).json()
    expect(body.agents[0]).toMatchObject({ id: 'h_a', turnCeiling: 3, capHit: true })
  })
})
