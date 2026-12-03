/**
 * Fleet page: Stop, Restart and "Restart all running" interrupt agents, so
 * each asks first. Nothing is sent until the operator confirms.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import HarnessesPage from './page'
import { toast } from 'sonner'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/fleet/retired-rows', () => ({ RetiredRows: () => null }))

const FLEET = [
  { id: 'h_alpha', name: 'alpha', status: 'running', tier: 'private', platform: 'discord', channel: 'general', models: ['m1'], costToday: 0, invocations: 0, health: { errors: 0 } },
  { id: 'h_beta', name: 'beta', status: 'running', tier: 'private', platform: 'discord', channel: 'general', models: ['m1'], costToday: 0, invocations: 0, health: { errors: 0 } },
]

let posts: string[]
let bodies: unknown[]
let bulkResult: unknown
let dailyLimits: unknown

beforeEach(() => {
  posts = []
  bodies = []
  bulkResult = {}
  dailyLimits = {}
  vi.mocked(toast.warning).mockClear()
  HTMLDialogElement.prototype.showModal = vi.fn()
  HTMLDialogElement.prototype.close = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(url)
      bodies.push(init.body ? JSON.parse(init.body as string) : undefined)
    }
    const body = url === '/api/harnesses' ? FLEET : url === '/api/harnesses/restart-running' ? bulkResult : url === '/api/fleet/daily-limits' ? dailyLimits : {}
    return { ok: true, status: 200, statusText: 'OK', json: async () => body }
  }))
})
afterEach(() => vi.unstubAllGlobals())

const button = (name: string | RegExp, scope: HTMLElement = document.body) =>
  within(scope).getByRole('button', { name, hidden: true })

async function alphaRow() {
  render(<HarnessesPage />)
  const cell = await screen.findByText('alpha')
  return cell.closest('tr')!
}

describe('fleet table actions', () => {
  it('asks before stopping, and sends nothing if cancelled', async () => {
    fireEvent.click(button('Stop', await alphaRow()))
    expect(screen.getByText('Stop alpha?')).toBeInTheDocument()
    expect(posts).toEqual([])
    fireEvent.click(button('Cancel'))
    expect(screen.queryByText('Stop alpha?')).toBeNull()
    expect(posts).toEqual([])
  })

  it('stops the agent once confirmed', async () => {
    fireEvent.click(button('Stop', await alphaRow()))
    fireEvent.click(button('Stop', document.querySelector('dialog')!))
    await waitFor(() => expect(posts).toEqual(['/api/harnesses/h_alpha/stop']))
  })

  it('asks before restarting one agent', async () => {
    fireEvent.click(button('Restart', await alphaRow()))
    expect(screen.getByText('Restart alpha?')).toBeInTheDocument()
    expect(posts).toEqual([])
    fireEvent.click(button('Restart', document.querySelector('dialog')!))
    await waitFor(() => expect(posts).toEqual(['/api/harnesses/h_alpha/restart']))
  })

  it('asks before restarting every running agent, naming how many', async () => {
    await alphaRow()
    fireEvent.click(button(/Restart all running/))
    expect(screen.getByText('Restart 2 running agents?')).toBeInTheDocument()
    expect(posts).toEqual([])
    fireEvent.click(button('Restart all'))
    await waitFor(() => expect(posts).toEqual(['/api/harnesses/restart-running']))
  })

  it('restarts only the skipped agents on "Restart anyway", not the ones already restarted', async () => {
    bulkResult = { restarted: ['h_alpha'], skipped: ['h_beta'], errors: {} }
    await alphaRow()
    fireEvent.click(button(/Restart all running/))
    fireEvent.click(button('Restart all'))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    const [message, opts] = vi.mocked(toast.warning).mock.calls[0] as [string, { duration: number; action: { label: string; onClick: () => void } }]
    expect(message).toContain('beta')
    expect(opts.action.label).toBe('Restart anyway')
    expect(opts.duration).toBeGreaterThanOrEqual(20_000)

    opts.action.onClick()
    await waitFor(() => expect(posts).toEqual(['/api/harnesses/restart-running', '/api/harnesses/h_beta/restart']))
    expect(bodies[1]).toEqual({ mode: 'quick', force: true })
  })
})

describe('daily limits in the fleet table', () => {
  it('shows spend against the cap, and flags an agent that hit a daily limit', async () => {
    dailyLimits = {
      agents: [
        { id: 'h_alpha', capUsd: 40, turnCeiling: 300, usage: { spendUsd: 1.5, turns: 4 }, capHit: false, ledgerError: false },
        { id: 'h_beta', capUsd: 10, turnCeiling: 300, usage: { spendUsd: 12, turns: 50 }, capHit: true, ledgerError: false },
      ],
    }
    render(<HarnessesPage />)
    const alpha = (await screen.findByText('alpha')).closest('tr')!
    expect(await within(alpha).findByText('$1.50 / $40.00 cap')).toBeInTheDocument()
    const beta = screen.getByText('beta').closest('tr')!
    expect(within(beta).getByText('daily limit hit')).toBeInTheDocument()
  })
})

describe('a blocked ledger in the fleet table', () => {
  it('shows an agent whose ledger is unreadable as blocked', async () => {
    dailyLimits = {
      agents: [{ id: 'h_alpha', capUsd: 10, turnCeiling: 300, usage: null, capHit: false, ledgerError: true }],
    }
    render(<HarnessesPage />)
    const alpha = (await screen.findByText('alpha')).closest('tr')!
    expect(await within(alpha).findByText('blocked: ledger unreadable')).toBeInTheDocument()
  })
})

describe('a pending restart in the fleet table', () => {
  it('keeps flagging an agent that is still paused after its cap was raised', async () => {
    dailyLimits = {
      agents: [
        { id: 'h_alpha', capUsd: 40, turnCeiling: 300, usage: { spendUsd: 12, turns: 4 }, capHit: false, ledgerError: false, restartPending: ['paused'] },
        { id: 'h_beta', capUsd: 10, turnCeiling: 300, usage: { spendUsd: 1, turns: 1 }, capHit: false, ledgerError: false, restartPending: ['cleared'] },
      ],
    }
    render(<HarnessesPage />)
    const alpha = (await screen.findByText('alpha')).closest('tr')!
    expect(await within(alpha).findByText('daily limit hit: restart to apply')).toBeInTheDocument()
    const beta = screen.getByText('beta').closest('tr')!
    expect(within(beta).getByText('restart pending')).toBeInTheDocument()
    expect(within(beta).getByText('$1.00 / $10.00 cap')).toBeInTheDocument()
  })
})
