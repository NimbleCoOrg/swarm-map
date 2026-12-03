/**
 * Daily limits card: shows today's usage against the effective limits, says
 * plainly when a save applies, offers a recreate only where one is needed,
 * and never turns unparseable input into a clear.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { DailyLimitsCard, LEDGER_ERROR_TEXT, fieldEdit, usageLine } from './daily-limits-card'
import { toast } from 'sonner'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const LIMITS = { spendUsd: 40, turns: 300 }
const draft = (text: string, bad = false, touched = true) => ({ text, bad, touched })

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

describe('fieldEdit', () => {
  it('sends a changed number and nothing for an unchanged one', () => {
    expect(fieldEdit(draft('25'), 40)).toBe(25)
    expect(fieldEdit(draft('40'), 40)).toBeUndefined()
  })
  it('clears only an empty field the browser calls valid', () => {
    expect(fieldEdit(draft(''), 40)).toBeNull()
    expect(fieldEdit(draft('', true), 40)).toBe('invalid')
    expect(fieldEdit(draft(''), null)).toBeUndefined()
  })
  it('treats an overflowing number as invalid, not as a clear', () => {
    expect(fieldEdit(draft('1e400'), 40)).toBe('invalid')
  })
  it('clears an unreadable line only once the field is edited', () => {
    expect(fieldEdit(draft('', false, false), 'unreadable')).toBeUndefined()
    expect(fieldEdit(draft('', false, true), 'unreadable')).toBeNull()
    expect(fieldEdit(draft('5'), 'unreadable')).toBe(5)
  })
})

let calls: Array<{ url: string; init?: RequestInit }>
let getBody: Record<string, unknown>
let restartReply: { status: number; body: unknown }

beforeEach(() => {
  vi.mocked(toast.error).mockClear()
  calls = []
  getBody = {
    supported: true,
    saved: { spendUsd: 40, turns: null },
    defaults: { spendUsd: 10, turns: 300 },
    ledger: { state: 'ok', usage: { spendUsd: 1.5, turns: 4 } },
    multiplex: false,
  }
  restartReply = { status: 200, body: { ok: true } }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    if (url.endsWith('/restart')) return { ok: restartReply.status === 200, status: restartReply.status, json: async () => restartReply.body }
    if (init?.method === 'PUT') return { ok: true, status: 200, json: async () => ({ success: true, unchanged: false }) }
    return { ok: true, status: 200, json: async () => getBody }
  }))
})
afterEach(() => vi.unstubAllGlobals())

async function saveSpend(value: string) {
  render(<DailyLimitsCard harnessId="h_x" />)
  const input = await screen.findByDisplayValue('40')
  fireEvent.change(input, { target: { value } })
  fireEvent.click(screen.getByText('Save'))
  await waitFor(() => expect(calls.some((c) => c.init?.method === 'PUT')).toBe(true))
  return JSON.parse(String(calls.find((c) => c.init?.method === 'PUT')?.init?.body))
}

describe('DailyLimitsCard', () => {
  it('renders nothing for a runtime other than Hermes', async () => {
    getBody = { supported: false }
    const { container } = render(<DailyLimitsCard harnessId="h_x" />)
    await waitFor(() => expect(calls.length).toBe(1))
    expect(container.innerHTML).toBe('')
  })

  it('shows usage against the limits, and no restart prompt before a save', async () => {
    render(<DailyLimitsCard harnessId="h_x" />)
    expect(await screen.findByText('$1.50 of $40 used today, 4 of 300 turns.')).toBeTruthy()
    expect(screen.queryByText('Restart to apply')).toBeNull()
  })

  it('shows an unreadable ledger in red as blocking', async () => {
    getBody.ledger = { state: 'error' }
    render(<DailyLimitsCard harnessId="h_x" />)
    const line = await screen.findByText(LEDGER_ERROR_TEXT)
    expect(line.className).toContain('text-destructive')
  })

  it('says an unreadable saved value is unreadable', async () => {
    getBody.saved = { spendUsd: 'unreadable', turns: null }
    render(<DailyLimitsCard harnessId="h_x" />)
    expect(await screen.findByText(/Unreadable value \(edit to replace\)\./)).toBeTruthy()
  })

  it('after setting a value, says it applies during the next turn and offers no restart', async () => {
    expect(await saveSpend('25')).toEqual({ values: { spendUsd: 25 }, expected: { spendUsd: 40, turns: null } })
    expect(await screen.findByText('Saved. The agent picks up the new limits during its next turn.')).toBeTruthy()
    expect(screen.queryByText('Restart to apply')).toBeNull()
  })

  it('after a clear, says the old value stays until a restart, and offers a recreate', async () => {
    expect(await saveSpend('')).toEqual({ values: { spendUsd: null }, expected: { spendUsd: 40, turns: null } })
    expect(await screen.findByText(/A cleared limit keeps its old value in the running agent/)).toBeTruthy()
    expect(screen.getByText('Restart to apply')).toBeTruthy()
  })

  it('on a multiplexing gateway, says the limits apply at start', async () => {
    getBody.multiplex = true
    await saveSpend('25')
    expect(await screen.findByText(/reads its limits only when it starts/)).toBeTruthy()
    expect(screen.getByText('Restart to apply')).toBeTruthy()
  })

  it('on an agent paused at its limit, offers a restart', async () => {
    getBody.ledger = { state: 'ok', usage: { spendUsd: 40.5, turns: 4 } }
    await saveSpend('60')
    expect(await screen.findByText(/The agent is paused/)).toBeTruthy()
  })

  it('restarts with a recreate, and offers Restart anyway when the agent is mid-task', async () => {
    restartReply = { status: 409, body: { busy: true, message: 'It is mid-task.' } }
    await saveSpend('')
    fireEvent.click(await screen.findByText('Restart to apply'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    const restart = calls.find((c) => c.url.endsWith('/restart'))
    expect(JSON.parse(String(restart?.init?.body))).toEqual({ mode: 'recreate' })
    const [msg, opts] = vi.mocked(toast.error).mock.calls[0] as unknown as [string, { action: { label: string } }]
    expect(msg).toBe('It is mid-task.')
    expect(opts.action.label).toBe('Restart anyway')
  })

  it('does not save text the browser cannot parse as a clear', async () => {
    render(<DailyLimitsCard harnessId="h_x" />)
    const input = await screen.findByDisplayValue('40')
    // A browser reports '' with validity.badInput for such text; jsdom does not, so stand it in.
    Object.defineProperty(input, 'validity', { value: { badInput: true } })
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByText('Enter a number.')).toBeTruthy()
    expect((screen.getByText('Save').closest('button') as HTMLButtonElement).disabled).toBe(true)
  })
})
