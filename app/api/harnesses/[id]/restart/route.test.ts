// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockHarness = vi.hoisted(() => ({
  get: vi.fn(),
  restart: vi.fn(),
  activity: vi.fn(),
}))
vi.mock('@/lib/services', () => ({ services: { harness: mockHarness } }))

const mockRef = vi.hoisted(() => ({ requireHarness: vi.fn() }))
vi.mock('@/lib/harness-ref', () => mockRef)

const mockTracker = vi.hoisted(() => ({ isRestarting: vi.fn(() => false) }))
vi.mock('@/lib/services/restart-tracker', () => mockTracker)

import { POST } from './route'

const NOW = Date.UTC(2026, 0, 2, 3, 5, 0)

function post(body?: unknown) {
  const request = new Request('http://localhost/api/harnesses/h_x/restart', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return POST(request, { params: Promise.resolve({ id: 'h_x' }) })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW })
  mockRef.requireHarness.mockReturnValue({ harness: { id: 'h_x', name: 'x', runtime: 'hermes' } })
  mockTracker.isRestarting.mockReturnValue(false)
  mockHarness.activity.mockReturnValue({ busy: false, lastActivityAt: null })
})

describe('POST /api/harnesses/[id]/restart', () => {
  it('restarts an idle agent as before', async () => {
    const res = await post({ mode: 'recreate' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, mode: 'recreate' })
    expect(mockHarness.restart).toHaveBeenCalledWith('h_x', 'recreate')
  })

  it('409s for a busy agent and restarts nothing', async () => {
    mockHarness.activity.mockReturnValue({ busy: true, lastActivityAt: NOW - 12_000 })
    const res = await post({ mode: 'rebuild' })
    expect(res.status).toBe(409)
    const data = await res.json()
    expect(data.busy).toBe(true)
    expect(data.error).toContain('mid-task')
    expect(data.error).toContain('12 seconds ago')
    expect(data.error).toContain('"force": true')
    expect(data.lastActivityAt).toBe(new Date(NOW - 12_000).toISOString())
    // The dashboard has its own control, so its wording leaves the API hint out.
    expect(data.message).toContain('12 seconds ago')
    expect(data.message).not.toContain('force')
    expect(mockHarness.restart).not.toHaveBeenCalled()
  })

  it('restarts a busy agent when forced, and marks the restart as forced', async () => {
    mockHarness.activity.mockReturnValue({ busy: true, lastActivityAt: NOW - 12_000 })
    const res = await post({ mode: 'quick', force: true })
    expect(res.status).toBe(200)
    expect(mockHarness.restart).toHaveBeenCalledWith('h_x', 'quick', { forced: true })
  })

  it('does not mark a restart as forced when the agent was idle', async () => {
    const res = await post({ force: true })
    expect(res.status).toBe(200)
    expect(mockHarness.restart).toHaveBeenCalledWith('h_x', 'quick')
  })

  it('only takes a boolean true as force', async () => {
    mockHarness.activity.mockReturnValue({ busy: true, lastActivityAt: NOW - 1_000 })
    const res = await post({ force: 'true' })
    expect(res.status).toBe(409)
    expect(mockHarness.restart).not.toHaveBeenCalled()
  })

  it('still 409s without a busy flag when a restart is already under way', async () => {
    mockTracker.isRestarting.mockReturnValue(true)
    const res = await post({})
    expect(res.status).toBe(409)
    expect((await res.json()).busy).toBeUndefined()
  })
})
