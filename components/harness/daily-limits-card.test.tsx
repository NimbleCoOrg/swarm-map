/**
 * Daily limits card: shows today's usage against the effective limits, says
 * when the running container still has other values, and restarts with a
 * recreate (a quick restart does not reload the .env).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { DailyLimitsCard, usageLine } from './daily-limits-card'
import { toast } from 'sonner'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const LIMITS = { spendUsd: 40, turns: 300 }

describe('usageLine', () => {
  it('reads usage against the limits', () => {
    expect(usageLine({ spendUsd: 7.125, turns: 18 }, LIMITS)).toBe('$7.13 of $40 used today, 18 of 300 turns.')
  })
  it('says when nothing is used yet today', () => {
    expect(usageLine({ spendUsd: 0, turns: 0 }, LIMITS)).toBe('No usage yet today.')
  })
  it('says when there is no usage data', () => {
    expect(usageLine(null, LIMITS)).toBe('No usage data.')
  })
})

let calls: Array<{ url: string; init?: RequestInit }>
let getBody: unknown
let restartReply: { status: number; body: unknown }

beforeEach(() => {
  calls = []
  getBody = {
    supported: true,
    saved: { spendUsd: 40, turns: null },
    defaults: { spendUsd: 10, turns: 300 },
    running: { spendUsd: 10, turns: 300 },
    usage: { spendUsd: 1.5, turns: 4 },
  }
  restartReply = { status: 200, body: { ok: true } }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    if (url.endsWith('/restart')) return { ok: restartReply.status === 200, status: restartReply.status, json: async () => restartReply.body }
    return { ok: true, status: 200, json: async () => getBody }
  }))
})
afterEach(() => vi.unstubAllGlobals())

describe('DailyLimitsCard', () => {
  it('renders nothing for a runtime other than Hermes', async () => {
    getBody = { supported: false }
    const { container } = render(<DailyLimitsCard harnessId="h_x" />)
    await waitFor(() => expect(calls.length).toBe(1))
    expect(container.innerHTML).toBe('')
  })

  it('shows usage and the saved-versus-running difference', async () => {
    render(<DailyLimitsCard harnessId="h_x" />)
    expect(await screen.findByText('$1.50 of $40 used today, 4 of 300 turns.')).toBeTruthy()
    expect(screen.getByText(/Saved: \$40 and 300 turns\. Running: \$10 and 300 turns\. Restart to apply\./)).toBeTruthy()
  })

  it('restarts with a recreate, and offers Restart anyway when the agent is mid-task', async () => {
    restartReply = { status: 409, body: { busy: true, message: 'It is mid-task.' } }
    render(<DailyLimitsCard harnessId="h_x" />)
    fireEvent.click(await screen.findByText('Restart to apply'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    const restart = calls.find((c) => c.url.endsWith('/restart'))
    expect(JSON.parse(String(restart?.init?.body))).toEqual({ mode: 'recreate' })
    const [msg, opts] = vi.mocked(toast.error).mock.calls[0] as unknown as [string, { action: { label: string } }]
    expect(msg).toBe('It is mid-task.')
    expect(opts.action.label).toBe('Restart anyway')
  })

  it('sends only the changed field, and null for a cleared one', async () => {
    render(<DailyLimitsCard harnessId="h_x" />)
    const input = await screen.findByDisplayValue('40')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => expect(calls.some((c) => c.init?.method === 'PUT')).toBe(true))
    const put = calls.find((c) => c.init?.method === 'PUT')
    expect(JSON.parse(String(put?.init?.body))).toEqual({
      values: { spendUsd: null },
      expected: { spendUsd: 40, turns: null },
    })
  })
})
